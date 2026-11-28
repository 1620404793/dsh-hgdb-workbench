/**
 * 用工作台的真实元数据覆盖同步原型里的假数据全局变量。
 *
 * 原型脚本（syncPrototypeScript.ts，由 docs/prototype/sync-redesign.html 抽出）
 * 通过 window.eval 在全局作用域执行，假数据常量都是顶层 `var`：
 *   TABLES / CATALOGS / NS_LIST / LEVELS / RULE_COUNT / ENDS
 * 因此可直接改 window 上的同名变量，再调用原型的 render* 重绘 —— 视觉效果与
 * 交互完全复用原型，只把「orders / 120,000 行 / pg-source-01 / 28 条规则」这类
 * 演示值换成真实工作台数据。
 *
 * 原则：
 * - 只替换有真实来源的值；没有真实来源（如物理行数）显示「—」，绝不编造。
 * - 保留原型的类型短码（PG/MYSQL/...）与 CDC 能力描述，它们是产品能力示意，
 *   不是「库里的假数据」，且 pickEnd 等交互依赖这些短码索引 ENDS。
 * - 任何一步失败都不回退到演示数据：清空为「—」并交由调用方给出提示。
 */

import { request, type Datasource } from "./api.ts";
import { installMappingRulesView } from "./syncMappingRulesView.ts";

/** 真实对象清单接口返回的一行。 */
type DbObject = { schema?: string; name: string; type?: string };
/** 映射规则接口返回结构。 */
type MappingDefaults = { total?: number; defaultVersion?: string };

/** 数据库类型 → 原型短码（与 SyncPrototypeTab.shortCode 保持一致）。 */
function shortCode(type: string): string | null {
  switch ((type || "").toUpperCase()) {
    case "POSTGRESQL":
    case "HGDB":
      return "PG";
    case "MYSQL":
      return "MYSQL";
    case "ORACLE":
      return "ORACLE";
    case "SQLSERVER":
      return "MSSQL";
    default:
      return null;
  }
}

/** 原型挂在 window 上的全局符号（只列需要改写的）。 */
type ProtoGlobals = {
  SRC?: string;
  TGT?: string;
  ENDS?: Record<string, Record<string, unknown>>;
  TABLES?: Record<string, unknown[]>;
  CATALOGS?: Record<string, string[]>;
  NS_LIST?: Record<string, string[]>;
  LEVELS?: Record<string, { nsOpts?: string[] }>;
  RULE_COUNT?: Record<string, number>;
  renderScope?: () => void;
  renderEndMeta?: (side: string) => void;
  renderCreatePreview?: (...args: unknown[]) => void;
  syncSplitHint?: () => void;
  pickEnd?: (side: string, value: string) => void;
};

/** 规则视图不依赖已配置的数据源：没有数据源时也要能按类型查看默认规则。 */
export function injectMappingRules(host: ParentNode): void {
  installMappingRulesView(host);
}

function win(): ProtoGlobals {
  return window as unknown as ProtoGlobals;
}

/**
 * 规则数只有一个真相来源：同时写方向模版计数、tpl-hint 与第③步预览里的
 * `cv-tpl`。原型 HTML 把「28 条规则」写死在这三处，漏掉任何一处都会在界面上
 * 留下演示数字。
 */
function writeRuleCount(host: ParentNode, total: number | null): void {
  const value = total === null ? "—" : String(total);
  const count = host.querySelector<HTMLElement>("#tpl-count");
  if (count) count.textContent = value;
  const sub = host.querySelector<HTMLElement>("#tpl-count-sub");
  if (sub) sub.textContent = total === null ? "条规则（读取失败）" : "条规则";
  const src = host.querySelector<HTMLSelectElement>("#tpl-src")?.value ?? "";
  const tgt = host.querySelector<HTMLSelectElement>("#tpl-tgt")?.value ?? "";
  const direction = src && tgt ? `${src}__${tgt}` : "";
  const hint = host.querySelector<HTMLElement>("#tpl-hint");
  if (hint) hint.textContent = `模版 ${direction} · ${value} 条规则`;
  const preview = host.querySelector<HTMLElement>("#cv-tpl");
  if (preview) preview.textContent = `${direction} · ${value} 条规则`;
}

/**
 * 以真实元数据覆盖原型假数据并重绘。
 *
 * @param host 原型根节点（.sy-proto host），用于改写写死在 HTML 里的文本/下拉。
 * @param sources 工作台真实数据源列表。
 * @returns 覆盖摘要，便于调用方决定提示文案；无真实数据时返回空结果。
 */
export async function injectRealProtoMetadata(
  host: ParentNode,
  sources: Datasource[],
): Promise<{ tables: number; schemas: number; ruleCount: number | null }> {
  const w = win();
  const result = { tables: 0, schemas: 0, ruleCount: null as number | null };

  // 方向模版的规则数只取决于源数据库类型，与「有没有配数据源」无关：
  // 必须在下面的 `!sources.length` 早退之前绑定，否则一个数据源都没配时，
  // 映射规则页永远显示「—（读取失败）」。
  installDirectionBinding(host);

  // 映射规则表按当前方向读取真实默认规则；同样不依赖已配置的数据源实例。
  installMappingRulesView(host);

  // 端点下拉即使一个实例都没有也要改写：原型写死的 pg-source-01 / my-source-03
  // 不能留在生产界面上，没有实例的类型应显示「未配置数据源」并禁用。
  rewriteEndpointOptions(host, sources ?? []);

  // 1) 真实映射规则总数（替换 28/24/19/22 的规则数）。失败则显示「—」。
  let ruleTotal: number | null = null;
  try {
    const defaults = await request<MappingDefaults>("/sync/mapping-defaults", "GET");
    if (typeof defaults?.total === "number") ruleTotal = defaults.total;
  } catch {
    /* 规则数拿不到就显示「—」，不保留原型数字 */
  }
  writeRuleCount(host, ruleTotal);

  if (!sources?.length) {
    if (ruleTotal !== null && w.RULE_COUNT) {
      for (const code of Object.keys(w.RULE_COUNT)) w.RULE_COUNT[code] = ruleTotal;
      result.ruleCount = ruleTotal;
    }
    return result;
  }

  // 2) 按数据源类型分组：每类取第一个实例做元数据来源（原型端点按类型短码索引）。
  const byCode = new Map<string, Datasource>();
  for (const ds of sources) {
    const code = shortCode(ds.type);
    if (code && !byCode.has(code)) byCode.set(code, ds);
  }

  // 3) 逐类型拉真实对象清单，覆盖 TABLES/CATALOGS/NS_LIST/LEVELS。
  //    并行拉取，任一类型失败只影响该类型。
  await Promise.all(
    Array.from(byCode.entries()).map(async ([code, ds]) => {
      let objects: DbObject[] = [];
      try {
        const page = await request<{ items?: DbObject[] }>(
          `/datasources/${encodeURIComponent(ds.id)}/objects?page=0&pageSize=100`,
          "GET",
        );
        objects = page?.items ?? [];
      } catch {
        objects = [];
      }

      // 3a) 表清单：类型 TABLE 的对象；行数无真实来源 → 「—」；CDC 能力未知 → 「—」。
      const tables = objects
        .filter((o) => (o.type ?? "TABLE").toUpperCase() === "TABLE")
        .map((o) => ({
          ns: o.schema ?? "",
          name: o.name,
          type: "TABLE",
          rows: "—",
          cdc: "—",
          cdcCls: "ghost",
        }));
      if (w.TABLES) w.TABLES[code] = tables;

      // 3b) 真实 schema 列表（去重、排序），替换 public/sales/audit。
      const schemas = Array.from(
        new Set(objects.map((o) => o.schema).filter((s): s is string => !!s)),
      ).sort();
      if (w.NS_LIST) w.NS_LIST[code] = schemas;
      if (w.LEVELS?.[code]) w.LEVELS[code].nsOpts = schemas;

      // 3c) 数据库层：用真实 databaseName 替换 pg-source-01 等假库名。
      if (w.CATALOGS && ds.databaseName) w.CATALOGS[code] = [ds.databaseName];

      if (code === w.SRC) {
        result.tables += tables.length;
        result.schemas = schemas.length;
      }
    }),
  );

  // 4) 规则数写入原型的 RULE_COUNT（所有类型统一用工作台真实总数）。
  if (ruleTotal !== null && w.RULE_COUNT) {
    for (const code of Object.keys(w.RULE_COUNT)) w.RULE_COUNT[code] = ruleTotal;
    result.ruleCount = ruleTotal;
  }

  // 5) 端点 option 已在函数开头改写；规则数统一由 writeRuleCount 同步到
  //    tpl-hint / cv-tpl，避免两处各留一个写死的「28 条规则」。
  writeRuleCount(host, ruleTotal);

  // 5b) 方向模版的联动已在函数开头绑定（见 installDirectionBinding 处的说明）：
  //     4x4 矩阵里那些「28/24/19/22 + N 阻断」是写死的，后端只按 sourceDb 过滤
  //     （targetDb 只改 targetType），所以矩阵「按方向变化」本身就是假数据。

  // 6) 调原型渲染函数重绘第①步（复用原型视觉/交互，只换了数据）。
  try {
    w.renderScope?.();
    w.renderEndMeta?.("src");
    w.renderEndMeta?.("tgt");
    w.syncSplitHint?.();
  } catch {
    /* 重绘失败不抛出：数据已覆盖，下一次原型交互会自然重绘 */
  }

  return result;
}

/** 下拉的 value 本身就是后端枚举；显示名只在 label 上，不参与请求。 */
const DB_ENUM = new Set(["POSTGRESQL", "MYSQL", "ORACLE", "SQLSERVER"]);

/**
 * 让方向模版的下拉与真实规则数联动。
 *
 * 原型脚本的 `pickTplDir()` 会在下拉变更时调用 `window.__hgdbTplChanged`，
 * 这里就是那个回调的实现：按当前源类型取 `/sync/mapping-defaults` 的 total，
 * 写进 `.tp-sum b`。取不到就显示「—」而不是留着上一次的数字（那会串方向）。
 */
function installDirectionBinding(host: ParentNode): void {
  const write = (total: number | null) => writeRuleCount(host, total);

  const load = async (source: string) => {
    // 下拉 value 已是枚举（POSTGRESQL/MYSQL/...），不能再转成显示名：
    // 后端只认这四个枚举值，传 "PostgreSQL" 会被 400 拒绝，规则数就永远显示失败。
    if (!DB_ENUM.has(source)) {
      write(null);
      return;
    }
    try {
      const defaults = await request<MappingDefaults>(
        `/sync/mapping-defaults?sourceDb=${encodeURIComponent(source)}&limit=1`,
        "GET",
      );
      write(typeof defaults?.total === "number" ? defaults.total : null);
    } catch {
      // 不编造：拿不到就明确显示读取失败，避免把上一个方向的数字留在屏上
      write(null);
    }
  };

  (window as unknown as { __hgdbTplChanged?: (s: string, t: string) => void }).__hgdbTplChanged =
    (source) => void load(source);

  // 首屏同步一次，避免默认选中值与静态占位数字不一致
  const src = host.querySelector<HTMLSelectElement>("#tpl-src")?.value ?? "POSTGRESQL";
  void load(src);
}

/**
 * 端点下拉的 option 写死在原型 HTML 里（pg-source-01 PostgreSQL 16.2 …）。
 * 保留 option 的 value（类型短码，pickEnd/ENDS 依赖它），只把显示文本换成
 * 工作台真实数据源实例名 + 类型；没有对应实例的类型则禁用该选项。
 *
 * 只取 #step-1 里的端点下拉：方向模版的两个下拉也用 .esel，若按类名全量匹配，
 * 它们会被改写成数据源实例名（方向是从四种数据库类型里选，不是选实例）。
 */
function rewriteEndpointOptions(host: ParentNode, sources: Datasource[]): void {
  const selects = host.querySelectorAll<HTMLSelectElement>(
    "#step-1 select.esel, .ends select.esel",
  );
  selects.forEach((sel) => {
    // 双保险：方向下拉带 tpl- 前缀 id，跳过它们
    if (sel.id === "tpl-src" || sel.id === "tpl-tgt") return;
    Array.from(sel.options).forEach((opt) => {
      const code = opt.value; // PG / MYSQL / ORACLE / MSSQL
      const match = sources.find((ds) => shortCode(ds.type) === code);
      if (match) {
        opt.textContent = `${match.name}　${match.type}`;
        opt.disabled = false;
      } else {
        // 无该类型数据源：保留选项但标注不可用，避免继续展示 pg-source-01 假名
        opt.textContent = `${code}　（未配置数据源）`;
        opt.disabled = true;
      }
    });
  });
}
