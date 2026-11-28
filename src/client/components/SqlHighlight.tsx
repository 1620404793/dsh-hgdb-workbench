import React from "react";

/**
 * SQL 词法高亮与显示用格式化。
 *
 * <p>两件事放在一起，是因为它们共用同一份词法切分：高亮要判断「这个词是不是关键字」，
 * 格式化要判断「这个括号是不是列清单」。各写一份必然分叉，最终出现「高亮说它是类型、
 * 格式化却把它当对象名」的不一致。
 *
 * <p>这里的格式化只产出**展示文本**：调用方必须仍然持有并执行原始 DDL。
 * 结构迁移的冻结步骤会逐字重放，界面若悄悄美化会让用户以为执行的是美化后的语句。
 */

const KEYWORDS = new Set(
  `select insert update delete from where and or not null is in like between join inner left right full outer on as create table view index sequence replace into values set distinct group by order having limit offset union all except intersect primary key foreign references unique check default constraint alter drop add column rename cascade if exists begin end commit rollback grant revoke with over partition rows range unbounded preceding following current row case when then else cast convert using database schema truncate asc desc`.split(
    /\s+/,
  ),
);

/** 列类型单独着色：DDL 复核时类型是最常跨方言比较的 token。 */
const TYPES = new Set(
  `int integer bigint smallint tinyint varchar nvarchar char nchar text ntext date datetime datetime2 smalldatetime timestamp time decimal numeric money smallmoney float real bit binary varbinary image uniqueidentifier json jsonb uuid boolean bool serial bigserial bytea clob blob number raw xml`.split(
    /\s+/,
  ),
);

/**
 * 高亮用的扫描正则。**分组顺序与边界必须和下面格式化用的 {@link SCAN} 一致**：
 * 两处各写一份是它们唯一可能的背离点，一旦不一致就会出现"高亮把方括号标识符当
 * 普通字符、格式化却当引号处理"这种自相矛盾的表现。
 *
 * <p>方括号（SQL Server）与 dollar-quoted 函数体（PostgreSQL）都必须认，否则
 * `[decimal](18, 2)` 里的数字会被当成编号、`$$...$$` 里的内容会被当成代码着色。
 */
const TOKEN =
  /(--[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|(\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$[\s\S]*?\$\1?\$)|('(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[(?:[^\]]|\]\])*\])|(\b\d+(?:\.\d+)?\b)|([A-Za-z_@#][A-Za-z0-9_$#]*)/g;

/** 把一段 SQL 切成高亮节点。返回的是片段数组，调用方负责放进 `<code>`。 */
export function highlightSql(sql: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  let last = 0,
    key = 0,
    m: RegExpExecArray | null;
  TOKEN.lastIndex = 0;
  while ((m = TOKEN.exec(sql))) {
    if (m.index > last) nodes.push(sql.slice(last, m.index));
    if (m[1]) nodes.push(<span className="sql-c" key={key++}>{m[1]}</span>);
    // dollar-quoted 函数体整段按字面量着色：里面是任意文本，不解释成关键字。
    else if (m[2]) nodes.push(<span className="sql-s" key={key++}>{m[2]}</span>);
    else if (m[3]) nodes.push(<span className="sql-s" key={key++}>{m[3]}</span>);
    else if (m[4]) nodes.push(<span className="sql-n" key={key++}>{m[4]}</span>);
    else if (KEYWORDS.has(m[5].toLowerCase()))
      nodes.push(<span className="sql-k" key={key++}>{m[5]}</span>);
    else if (TYPES.has(m[5].toLowerCase()))
      nodes.push(<span className="sql-t" key={key++}>{m[5]}</span>);
    else nodes.push(m[5]);
    last = m.index + m[0].length;
  }
  nodes.push(sql.slice(last));
  return nodes;
}

/* ══════════════════════════════════════════════════════════════════════
   显示格式化
   ─────────────────────────────────────────────────────────────────────
   只做三件事：在列清单的括号处换行、括号内顶层逗号分行、语句之间空一行。
   不做关键字大写、不做类型对齐 —— 前者会改动文本观感却没增加信息，后者在
   窄栏里必然错位。

   三条硬约束，违反任何一条就不格式化（返回 null），界面保持原文：
   1. 已经像手工排过版的脚本不动（避免把好看的 DDL 重新揉一遍反而更差）；
   2. 括号必须配平（配不平说明词法切分不可靠，宁可不猜）；
   3. 去掉空白后必须与原文逐字相同（格式化永远不许增删字符）。
   ══════════════════════════════════════════════════════════════════════ */

const INDENT = "  ";

/**
 * 括号前遇到这些词时保持行内：`varchar(50)`、`numeric(10,2)`。
 * 类型后面的括号是长度/精度，拆成多行只会更难读。
 */
const INLINE_AFTER_TYPE = TYPES;

/**
 * 括号前遇到这些词时也保持行内：`PRIMARY KEY (a, b)`、`CHECK (a IN (1, 2))`。
 * 约束与函数调用的括号是单行的语义单元，拆行后读者要在两屏之间配对括号。
 */
const INLINE_AFTER_WORD = new Set(
  `key unique references check in values as using on default constraint generated identity over returning`.split(
    /\s+/,
  ),
);

type PieceKind =
  | "comment"
  | "quoted"
  | "space"
  | "word"
  | "number"
  | "punct"
  /** `$$ ... $$`、`$tag$ ... $tag$` 这类 PostgreSQL 函数体：整段不参与排版。 */
  | "dollar"
  | "other";

interface Piece {
  kind: PieceKind;
  text: string;
}

/**
 * 词法扫描。分组顺序即优先级，改动这里要同步想清楚每条规则的边界：
 *
 * <ol>
 *   <li><b>注释</b>先切：`--` 到行尾、`/* ... *／` 到闭合，内部一律不解释；</li>
 *   <li><b>PostgreSQL dollar-quoted</b>：`$$ ... $$` 或 `$tag$ ... $tag$`。函数体里
 *       往往是任意文本（含 `--`、含分号、含不配平的括号），当成 SQL 去排版会把
 *       注释后的换行挪走、把字符串拆开。整段当原子处理是唯一安全的做法；</li>
 *   <li><b>引号字面量</b>：`'...'`、`"..."`、`` `...` ``，以及 SQL Server 的
 *       `[...]`。方括号必须认，否则 `[decimal](18, 2)` 里的精度括号会被误判成
 *       列清单而被拆成四行；</li>
 *   <li>空白、标识符、数字、单个标点、其余字符。</li>
 * </ol>
 */
const SCAN =
  /(--[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|(\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$[\s\S]*?\$\1?\$)|('(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[(?:[^\]]|\]\])*\])|(\s+)|([A-Za-z_@#][A-Za-z0-9_$#]*)|(\d+(?:\.\d+)?)|([(),;])|([\s\S])/g;

function piecesOf(sql: string): Piece[] {
  const out: Piece[] = [];
  SCAN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SCAN.exec(sql))) {
    if (m[0] === "") {
      // 零宽匹配（理论上不会出现）：跳一格，避免死循环。
      SCAN.lastIndex += 1;
      continue;
    }
    const kind: PieceKind = m[1]
      ? "comment"
      : m[2]
        ? "dollar"
        : m[3]
          ? "quoted"
          : m[4]
            ? "space"
            : m[5]
              ? "word"
              : m[6]
                ? "number"
                : m[7]
                  ? "punct"
                  : "other";
    out.push({ kind, text: m[0] });
  }
  return out;
}

/** 从第 openIndex 个 `(` 开始，判断这一组括号内是否有一级逗号（即是不是列/参数清单）。 */
function groupHasTopLevelComma(list: Piece[], openIndex: number): boolean {
  let depth = 0;
  for (let i = openIndex; i < list.length; i += 1) {
    const piece = list[i];
    if (piece.kind !== "punct") continue;
    if (piece.text === "(") depth += 1;
    else if (piece.text === ")") {
      depth -= 1;
      if (depth === 0) return false;
    } else if (piece.text === "," && depth === 1) return true;
  }
  return false;
}

/** 下一个非空白分片；用于「注释后面跟的是不是逗号」这类一步前瞻。 */
function nextMeaningful(list: Piece[], from: number): number {
  for (let i = from; i < list.length; i += 1) {
    if (list[i].kind !== "space") return i;
  }
  return -1;
}

/**
 * 只有建表类的语句才把列清单拆成多行。
 *
 * <p>`CREATE INDEX i ON t (a, b)`、`SELECT a, b FROM t` 里的逗号是**并列项**，
 * 拆开只会让一条本来能一眼读完的语句变成四行、还把括号配对推到屏幕外。
 * 列清单不一样：一行一个列定义、每个定义自带类型和约束，拆开才好逐列对比。
 */
function breaksColumnList(lead: string, second: string): boolean {
  return (
    (lead === "create" && (second === "table" || second === "type")) ||
    lead === "alter"
  );
}

/**
 * 查询类语句的子句关键字：每个子句另起一行。
 *
 * <p>只对查询类语句生效。建表语句里也有 `ON`（`PRIMARY KEY ... ON` 不存在，
 * 但 `CREATE INDEX ... ON` 有），若无条件断行会把索引 DDL 拆成两行却没有信息增益。
 */
const CLAUSE = new Set(
  `from where having union except intersect join inner left right full outer on group order limit offset returning values set into`.split(
    /\s+/,
  ),
);

/**
 * 这些词不是独立的子句，而是紧跟其后的那个子句的**前缀**：
 * `LEFT JOIN`、`INNER JOIN`、`CROSS JOIN`。
 *
 * <p>它们本身是断行的位置（一行应当以 `LEFT JOIN b` 开头，而不是以 `JOIN b` 开头），
 * 但断在它们身上之后，后面的 `JOIN` 不能再断一次 —— 否则原文一个短语会被拆成
 * `LEFT` 和 `JOIN b` 两行，读起来像两件事。
 */
const JOIN_QUALIFIER = new Set(
  `left right full inner outer cross`.split(/\s+/),
);

/** 语句是否按「子句一行」排版：查询与视图定义。 */
function breaksClauses(lead: string, second: string): boolean {
  if (lead === "select" || lead === "insert" || lead === "update" || lead === "delete")
    return true;
  if (lead === "create" && (second === "view" || second === "table")) return true;
  if (lead === "with") return true;
  return false;
}

/** 看起来已经是手工排过版：多行且过半行有缩进或以下括号收尾。 */
function looksFormatted(sql: string): boolean {
  const lines = sql.split("\n");
  if (lines.length < 3) return false;
  const structured = lines.filter((line) => /^(\s{2,}|\t|\))/.test(line)).length;
  return structured * 2 >= lines.length;
}

function reformat(source: string): string | null {
  const list = piecesOf(source);
  let out = "";
  let indent = 0;
  let inline = 0;
  let block = 0;
  let lineEmpty = true;
  let gapSpace = false;
  let gapNewline = false;
  let prevWord: string | null = null;
  /** 当前语句的前两个关键字：决定这一段是否按列清单排版。 */
  let lead = "";
  let second = "";
  let wordCount = 0;
  /** 当前行是否由 JOIN 限定词（LEFT/INNER/...）开头；用于不让紧随的 JOIN 再断一次。 */
  let openedLineWithQualifier = false;
  /** 上一段是行尾注释：紧随其后的逗号必须写到下一行行首（见注释分支）。 */
  let afterComment = false;

  /**
   * 换行。**不做任何针对已输出文本的后处理**。
   *
   * <p>早先这里写的是 `out.replace(/[ \t]+$/, "")`，收尾还有
   * `replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n")`。这些是全局替换，
   * 会穿透到块注释和跨行字符串字面量内部：`/* a   \n b *／` 里的行尾空格会被删掉，
   * `DEFAULT 'x   \ny'` 里的空格也会被删掉 —— 那是在改数据，不是改排版。
   *
   * <p>而且这些替换本来就是多余的：`gapSpace` 只在 {@link put} 里作为前缀消费，
   * 每一段空白后面必然紧跟一个 token，所以 `out` 永远不会以我们自己加的空格结尾。
   * 删掉它们之后，"改空白"这件事完全由 append 时决定，不再有回写全量字符串的路径。
   */
  const endLine = () => {
    if (!lineEmpty) {
      out += "\n";
      lineEmpty = true;
    }
    gapSpace = false;
    gapNewline = false;
    // 换行之后"本行由哪个词开头"还没确定，等真正的首个 token 落位再赋值。
    openedLineWithQualifier = false;
  };
  const put = (text: string, space: boolean) => {
    if (lineEmpty) {
      out += INDENT.repeat(indent);
      lineEmpty = false;
    } else if (space && !out.endsWith(" ")) out += " ";
    out += text;
    lineEmpty = false;
  };

  for (let i = 0; i < list.length; i += 1) {
    const piece = list[i];
    if (piece.kind === "space") {
      gapSpace = true;
      if (piece.text.includes("\n")) gapNewline = true;
      continue;
    }

    if (piece.kind === "comment") {
      if (gapNewline) endLine();
      /**
       * 只有 `--` 行注释必须独占一行，因为它到行尾为止，后面接着写就会被注释掉。
       *
       * <p>`/* ... *／` 块注释是自闭合的，后面可以继续接内容，强制换行会把
       * `(/* 主键 *／ id int, n text)` 这种紧凑写法拆得很难读。所以块注释按普通
       * token 处理，只保留原文里本来就有的空格。
       */
      const lineComment = piece.text.startsWith("--");
      put(piece.text, gapSpace);
      if (lineComment) {
        endLine();
        afterComment = true;
      } else {
        gapSpace = true;
        afterComment = false;
      }
      prevWord = null;
      continue;
    }

    /**
     * `$$ ... $$` 函数体：整段原样吐出，内部空白一点都不动。
     *
     * <p>函数体是"SQL 里的文本"，不是 SQL：里面有 `--` 行注释、有分号、有未必配平的
     * 括号、有自定义的缩进风格。当普通代码去排版只会把它弄坏（实测会把 `-- 计算`
     * 之后的换行挪走、把过程体切成一句一句）。所以这里按原子处理：只把它放到一个
     * 合法的位置，内容逐字保留。
     */
    if (piece.kind === "dollar") {
      if (gapNewline) endLine();
      // 前置空白沿用原文：`AS $$ ... $$` 与 `AS\n$$` 都保持作者的选择。
      put(piece.text, gapSpace);
      gapSpace = false;
      gapNewline = false;
      afterComment = false;
      prevWord = null;
      continue;
    }

    if (piece.kind === "punct") {
      if (piece.text === "(") {
        const word = (prevWord ?? "").toLowerCase();
        const typeLike = INLINE_AFTER_TYPE.has(word);
        const wordLike = INLINE_AFTER_WORD.has(word);
        const breaks =
          !typeLike && !wordLike && breaksColumnList(lead, second) && groupHasTopLevelComma(list, i);
        if (breaks) {
          put("(", true);
          indent += 1;
          block += 1;
          endLine();
        } else {
          // 括号前是否留空格，沿用原文：`varchar(20)` 保持紧贴，`ON t (a, b)`
          // 保持分开。这里不替用户决定风格，只保证不把两者搅成一种。
          put("(", gapSpace);
          inline += 1;
          gapSpace = false;
          gapNewline = false;
        }
        prevWord = null;
        continue;
      }
      if (piece.text === ")") {
        if (inline > 0) {
          inline -= 1;
          // 括号内一级逗号：`numeric(12,2)` 保持紧凑，参数清单才加空格。
          put(")", false);
        } else if (block > 0) {
          block -= 1;
          indent = Math.max(0, indent - 1);
          // 收括号回到列清单起始列，和开括号对齐。
          endLine();
          put(")", false);
        } else {
          put(")", false);
        }
        gapSpace = false;
        gapNewline = false;
        prevWord = null;
        continue;
      }
      if (piece.text === ",") {
        /**
         * 行尾注释之后的逗号：留在注释那一行会被注释吃掉，所以挪到下一行。
         * 挪过去之后就让紧随其后的下一列接在同一行（`, name text`），
         * 而不是让一个孤零零的逗号独占一行、把一列撑成三行。
         */
        if (afterComment && inline === 0 && block > 0) {
          afterComment = false;
          endLine();
          put(",", false);
          gapSpace = true;
          prevWord = null;
          continue;
        }
        afterComment = false;
        // 括号内的逗号一律紧贴两侧：`numeric(12,2)`、`varchar(20)`。
        put(",", false);
        // 只有列清单内部的一级逗号才换行；顶层逗号（`SELECT a, b`）保持行内。
        if (inline === 0 && block > 0) endLine();
        else gapSpace = inline === 0;
        prevWord = null;
        continue;
      }
      // `;`：语句结束。顶层语句之间空一行，让批量脚本能一眼分段。
      put(";", false);
      endLine();
      if (block === 0 && inline === 0) out += "\n";
      prevWord = null;
      lead = "";
      second = "";
      wordCount = 0;
      continue;
    }

    // 普通 token（标识符、关键字、字面量、数字、运算符）。
    if (gapNewline) endLine();
    const lower = piece.kind === "word" ? piece.text.toLowerCase() : "";
    /**
     * 查询类语句在子句关键字**之前**断行，让 `FROM / WHERE / JOIN` 各自起头。
     *
     * <p>`block === 0` 才断：列清单内部的 `ON`、`SET` 属于列定义本身，在那一层
     * 断行会把一列拆成两行，正好和"一列一行"的目标相反。
     * `wordCount > 1` 避免把语句首词（`CREATE ... SELECT` 里的 SELECT）当成子句。
     *
     * <p>`JOIN` 前面刚断开过限定词时不再断：`LEFT JOIN` 是一个短语，断两次会
     * 得到孤零零的 `LEFT` 和换行的 `JOIN b`，读起来像两件事。
     */
    const qualifierJustBroke =
      openedLineWithQualifier && JOIN_QUALIFIER.has((prevWord ?? "").toLowerCase());
    if (
      piece.kind === "word" &&
      block === 0 &&
      wordCount > 1 &&
      CLAUSE.has(lower) &&
      breaksClauses(lead, second) &&
      !lineEmpty &&
      !(lower === "join" && qualifierJustBroke)
    )
      endLine();
    // `schema.table` 两侧不留空格。
    const tight = piece.kind === "other" && piece.text === ".";
    /** `put` 会清掉 `lineEmpty`，所以先记下"这个词是否开启新的一行"。 */
    const startsLine = lineEmpty;
    /**
     * 空格只来自原文空白（`gapSpace`），且一次只消费一次：token 输出后就没有
     * "待补的空格"了。保留会把 `varchar(20)` 变成 `varchar (20)`、`p(id)` 变成
     * `p (id)` —— 格式化只该改换行与缩进，不该顺手改掉作者自己的空格风格。
     */
    put(piece.text, gapSpace && !tight);
    /**
     * 记录"本行现在由什么词开头"。
     *
     * <p>必须在 `put` 之后算：`put` 会按需补缩进并清掉 `lineEmpty`，只有在它执行
     * 完之后，"这个词是不是这一行的第一个词"才是确定的。
     */
    openedLineWithQualifier = piece.kind === "word" && JOIN_QUALIFIER.has(lower) && startsLine;
    gapSpace = false;
    gapNewline = false;
    if (piece.kind === "word") {
      prevWord = piece.text;
      if (wordCount === 0) lead = lower;
      else if (wordCount === 1) second = lower;
      wordCount += 1;
    } else if (piece.kind === "quoted") {
      /**
       * 引号标识符也要参与"是不是类型名"的判断。
       *
       * <p>SQL Server 的列类型常写成 `[decimal](18, 2)`、`[nvarchar](50)`：括号前
       * 是一个方括号标识符。如果把它当成"未知的前一个词"，精度括号就会被误判成
       * 列清单而拆成四行。这里把引号内的裸名字交给同一个判断，`[decimal]` 认成
       * decimal、`[Foo]` 认不出就正常按列清单处理。
       */
      prevWord = piece.text.replace(/^[["'`]+|[\]"'`]+$/g, "");
    } else if (piece.kind === "other" && tight) prevWord = null;
    else if (piece.kind !== "number") prevWord = null;
  }

  // 括号没配平：词法切分不可靠，放弃格式化而不是输出半截结构。
  if (block !== 0 || inline !== 0) return null;
  /**
   * 只裁掉首尾空白，不做任何内部替换。
   *
   * <p>`trim()` 是安全的：它只动整段文本的两端，而两端必然是编辑器层面的填充空白，
   * 不可能是字面量内部的内容。
   */
  return out.trim() || null;
}

/**
 * 把格式化结果切回 token，用于逐位比对。
 *
 * <p>只保留非空白分片：格式化允许做的唯一改动就是空白，所以比对时不看空白。
 */
function tokenizePlain(sql: string): Piece[] {
  return piecesOf(sql).filter((piece) => piece.kind !== "space");
}

/**
 * 校验格式化**没有改变任何非空白字符，也没有改变 token 边界**。
 *
 * <p>核心是「逐位比对 token 序列」，而不是「去掉空白再比对字符串」。后者看起来
 * 更简单，但会漏掉最危险的一类错误：`ORDER BY id` 丢了空格会粘成 `ORDERBYid`，
 * 而 `ORDERBYid` 去掉空白后与原文**完全相等**，校验照样通过。逐位比对不会漏：
 * 两个相邻单词一旦被粘成一个，扫描出来的就是单个更长的 word，长度与内容都对不上。
 *
 * <p>这也顺带覆盖了反方向（凭空插入空白）：`t.col` 若被排成 `t . col`，token
 * 序列其实不变，但那只是改排版风格、不改语义 —— SQL 里空白除了分隔作用没有别的
 * 含义，所以这种在语义上是安全的，不必拦。<b>拦的只有"该分隔的没分隔"</b>，
 * 因为那才会真正改变语句含义。
 */
function preservesText(source: string, formatted: string): boolean {
  const before = tokenizePlain(source);
  const after = tokenizePlain(formatted);
  if (before.length !== after.length) return false;
  for (let i = 0; i < before.length; i += 1) {
    // 类型也要一致：`1` 被当成标识符、或标识符被当成数字，都说明扫描口径变了。
    if (before[i].kind !== after[i].kind || before[i].text !== after[i].text) return false;
  }
  return true;
}

const squeeze = (value: string) => value.replace(/\s+/g, "");

/**
 * 生成展示用的排版文本。
 *
 * <p><b>铁律：格式化不影响 SQL。</b>它只可能改变空白（空格、换行、缩进）的分布，
 * 绝不增删任何非空白字符，也绝不改变 token 边界。任何一条校验不通过就返回
 * `null`，调用方展示原文 —— 结构迁移的冻结 DDL 是逐字重放的，界面排版一旦
 * 动了字符，用户看到的就不是将要执行的那份语句。
 *
 * @returns 排版结果；`null` 表示「不需要/不适合/不安全格式化」，调用方应展示原文。
 */
export function formatSql(sql: string): string | null {
  /**
   * 不做全局换行归一化。
   *
   * <p>`\r\n` 出现在字符串字面量里（默认值、注释文本）时，归一化会改掉数据本身。
   * 这里只把**首尾**的空白裁掉，中间一律交给 token 扫描：`\r` 属于 `\s`，
   * 会被当成空白分片，最终输出统一用 `\n`，而字面量内部的 `\r\n` 因为被整段
   * 包在 quoted 分片里，原样保留。
   */
  const source = sql.trim();
  if (!source.trim()) return null;
  if (looksFormatted(source)) return null;
  const formatted = reformat(source);
  if (!formatted || formatted === source) return null;
  if (!preservesText(source, formatted)) return null;
  return formatted;
}