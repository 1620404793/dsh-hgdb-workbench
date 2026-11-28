import React, { useEffect, useRef, useState } from "react";
import { request, requestKey, type Revision } from "../api.ts";
import type { WorkspaceState } from "../useWorkspace.tsx";
import { DatabaseBatchPanel } from "../components/DatabaseBatchPanel.tsx";
import { SqlEditor } from "../components/SqlEditor.tsx";
import { statusView } from "../components/RewriteStatus.ts";

/**
 * 编辑器高度（px）。null 表示沿用 CSS 的响应式默认值。
 *
 * <p>存进 localStorage 是因为这个高度是"我这块屏幕看多少行 SQL"的个人偏好，
 * 每次回到本页都重新拉一遍手感很差；但它是纯视图状态，所以不进后端也不进 URL。
 */
const EDITOR_HEIGHT_KEY = "hgdb.rewrite.editorHeight.v1";
const EDITOR_MIN = 240;

/**
 * 窄容器判定：与 `@container hgdb-wb (max-width: 920px)` 同口径。
 *
 * <p>必须读真实容器宽度，不能拿 `innerWidth` 近似：`hgdb-wb` 是 workbench 自己
 * （`container-type: inline-size`），侧栏占位后它比窗口窄得多（实测窗口 1080 时
 * 容器只有 800）。一旦判断错，上下堆叠时算出的默认高度和把手上限会与真实高度
 * 差一倍以上，拖动起手就跳。
 *
 * <p>无 DOM 时（单测/首帧）退回窗口宽度：宁可估错夹紧上限，也不要抛错。
 */
function stackedPanes(): boolean {
  const host = globalThis.document?.querySelector?.(".hgdb");
  const width = host?.getBoundingClientRect?.().width || (globalThis.innerWidth ?? 1200);
  return width <= 920;
}

/** 堆叠布局单块代码区的下限：比双栏的 240 低，否则两块加起来必然超过矮屏。 */
const STACKED_MIN = 120;

/**
 * 编辑器当前实际能拿到的竖直空间，直接量 DOM。
 *
 * <p>只用于两件事：给把手一个「现在多高」的兜底值，以及拖动时量不到 DOM 的降级
 * 估算。真正的布局高度由 CSS flex 分配决定，这里不再参与任何高度决策 —— 旧实现
 * 从 100vh 减一个猜测的固定开销（330px），和真实排版差 20~70px，编辑器底部就落到
 * 折叠线以下（用户看到「代码区被裁掉」）。
 */
function availableEditorRoom(): number {
  const workbench = globalThis.document?.querySelector?.(".rw-workbench");
  const head = globalThis.document?.querySelector?.(".rw-pane-head");
  if (workbench) {
    const total =
      Math.round((workbench.getBoundingClientRect?.().height ?? 0) -
        (head?.getBoundingClientRect?.().height ?? 0));
    // 还没布局（高度为 0）时不要采信，否则会算出负数。
    if (total > STACKED_MIN) return total;
  }
  const viewport = globalThis.innerHeight ?? 900;
  return Math.max(STACKED_MIN, viewport - 353);
}

/**
 * 单块代码区的高度上限（只用于夹紧手动拖动，不参与默认布局）。
 *
 * <p>默认高度由 CSS 的 flex 分配决定，永远装得进屏幕；这里是「人主动能拉到多高」。
 * 用户明确要求允许拉高出屏（代价是页面滚动），所以上限给到整屏而不是「刚好装下」：
 * 若按可用空间当上限，把手一动就到顶，等于把手废掉。堆叠时两块上下相加，单块给
 * 半个视口，拖到底约等于一块整屏。
 */
function maxEditorHeight(): number {
  const viewport = globalThis.innerHeight ?? 900;
  if (stackedPanes()) return Math.max(STACKED_MIN, Math.floor(viewport / 2));
  return Math.max(EDITOR_MIN, Math.round(viewport));
}

/**
 * 读回用户上次拖出的高度，并夹到「当前可调区间」。
 *
 * <p>夹紧是必需的：高度是跟着人走的偏好，不是跟着屏幕走的。在 27 寸显示器上拖到
 * 700px 很合理，换到 587px 高的笔记本窗口后同样的数字就顶出屏幕底部。
 *
 * <p>存的值超过当前上限时退回自动分配（null），而不是硬夹到上限：硬夹会让一进
 * 页面就用满整个高度，用户以为「默认就长这样」，其实是被旧偏好撑开的。默认态
 * 必须是「自适应装进屏幕」的那一个。
 */
function readEditorHeight(): number | null {
  try {
    const raw = globalThis.localStorage?.getItem(EDITOR_HEIGHT_KEY);
    const value = raw ? Number.parseInt(raw, 10) : Number.NaN;
    if (!Number.isFinite(value) || value < STACKED_MIN) return null;
    return value > maxEditorHeight() ? null : value;
  } catch {
    return null;
  }
}

function writeEditorHeight(value: number) {
  try {
    globalThis.localStorage?.setItem(EDITOR_HEIGHT_KEY, String(Math.round(value)));
  } catch {
    // 隐私模式/配额满：只影响本次会话，不打断拖动。
  }
}

/**
 * 编辑器默认高度：完全由 CSS 的 flex 分配决定，这里只给把手一个「现在多高」。
 *
 * <p>优先读真实渲染高度（`shell.current`）；读不到时用可用空间估算，只为让
 * aria-valuenow 有个合理值，不参与任何布局决策。
 */
function defaultEditorHeight(): number {
  const room = availableEditorRoom();
  const resize = globalThis.document?.querySelector?.(".rw-resize");
  const handleH = resize?.getBoundingClientRect?.().height ?? 12;
  const usable = Math.max(STACKED_MIN, room - handleH);
  return stackedPanes() ? Math.floor(usable / 2) : usable;
}

/**
 * 拖动期间锁住整页的光标与选词。
 *
 * <p>直接写 body 的内联样式而不是加 class：整套业务样式被包在
 * `@scope (.hgdb)` 里，`body.xxx` 这类规则根本不会生效。内联样式还能在松开时
 * 精确还原成空串，不会残留上一层样式。
 *
 * <p>禁选词是必需的：指针划过代码区时浏览器会顺手选走一大段 SQL，
 * 松手后那段高亮选中看起来就像"编辑器被我拖坏了"。
 */
const bodyStyleBackup: { cursor: string; userSelect: string } = {
  cursor: "",
  userSelect: "",
};
function lockBody() {
  const body = globalThis.document?.body;
  if (!body) return;
  bodyStyleBackup.cursor = body.style.cursor;
  bodyStyleBackup.userSelect = body.style.userSelect;
  body.style.cursor = "ns-resize";
  body.style.userSelect = "none";
}
function restoreBody() {
  const body = globalThis.document?.body;
  if (!body) return;
  body.style.cursor = bodyStyleBackup.cursor;
  body.style.userSelect = bodyStyleBackup.userSelect;
}

/** 16px line icons, drawn here so the mode switch never falls back to emoji glyphs. */
function BoltIcon({ size = 15 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M13 2 4.5 13.2H11l-1 8.8 8.5-11.2H12L13 2Z" />
    </svg>
  );
}

function GridIcon({ size = 15 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      aria-hidden="true"
    >
      <rect x="3.5" y="3.5" width="7" height="7" rx="1.4" />
      <rect x="13.5" y="3.5" width="7" height="7" rx="1.4" />
      <rect x="3.5" y="13.5" width="7" height="7" rx="1.4" />
      <rect x="13.5" y="13.5" width="7" height="7" rx="1.4" />
    </svg>
  );
}

function ArrowIcon({ size = 15 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 12h15M13 6l6 6-6 6" />
    </svg>
  );
}

function SpinnerIcon() {
  return (
    <svg
      className="rw-spin"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <circle
        cx="12"
        cy="12"
        r="9"
        stroke="currentColor"
        strokeWidth="2.4"
        opacity=".25"
      />
      <path
        d="M21 12a9 9 0 0 0-9-9"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function RewriteTab({ state }: { state: WorkspaceState }) {
  const {
    busy,
    sourceSql,
    setSourceSql,
    dialect,
    setDialect,
    candidate,
    setCandidate,
    parentRevisionId,
    setParentRevisionId,
    revision,
    setRevision,
    act,
  } = state;
  const {
    targetDialect,
    setTargetDialect,
    sourceVersion,
    setSourceVersion,
    targetVersion,
    setTargetVersion,
    targetSchema,
    setTargetSchema,
    editBase,
    setEditBase,
  } = state;
  const [view, setView] = useState("online");
  /** 组件最外层节点：用来向上定位 tabpanel，把「在线改写可见」同步成 .rw-fit。 */
  const root = useRef<HTMLDivElement>(null);
  /**
   * 把「在线改写可见」这一个事实同步成祖先上的 .rw-fit 类。
   *
   * <p>编辑器的自适应高度依赖一条纵向 flex 链（fw-body → main → tabpanel →
   * .rw-online → 工作区 → 编辑器）。这条链只能在「在线改写」视图下成立：切到
   * 「数据库批量改写」后，同样的 flex 会把下面的改写范围/任务列表两张卡片压进
   * 一屏并裁掉超出的行。
   *
   * <p>用类而不是 CSS 的 :has()：:has() 无法同时表达「tabpanel 处于激活态」和
   * 「在线视图未隐藏」两个条件，嵌套后代 :has() 在 jsdom 里还会让整页样式重算
   * 慢到测试超时。这里由 React 在状态变化时同步类，判据唯一且零成本。
   */
  useEffect(() => {
    const online = view === "online";
    const tabpanel = root?.current?.closest?.('[role="tabpanel"]');
    const targets = [
      tabpanel,
      tabpanel?.parentElement,
      tabpanel?.parentElement?.parentElement,
    ].filter((node): node is Element => !!node);
    for (const node of targets) node.classList.toggle("rw-fit", online);
    return () => {
      for (const node of targets) node.classList.remove("rw-fit");
    };
  }, [view]);
  /**
   * 总览点任务时可能要求直接落在「数据库批量改写」：改写任务与结构迁移任务都挂在那个视图
   * 里的任务列表上，停在「在线改写」会让人以为任务丢了。深链消费后清空，避免用户手动切回
   * 在线改写又被强行拽走。
   */
  useEffect(() => {
    const focusView = state.focusRewriteView;
    const wanted =
      state.focusRewriteTask != null || state.focusMigration != null || focusView === "migrate";
    if (!wanted) return;
    setView("database");
  }, [state.focusRewriteTask, state.focusMigration, state.focusRewriteView]);
  /** Local, so the primary button can say "改写中" without hijacking other busy work. */
  const [converting, setConverting] = useState(false);
  /**
   * 用户手动拉出的编辑器高度；null 表示沿用 CSS 的响应式默认值。
   *
   * <p>一旦拖动过就不再回落到默认值：默认值是"按窗口算一个够用的大小"，而人一旦
   * 亲手拉过，就是明确表示"我这段 SQL 需要更多行"。
   */
  const [editorHeight, setEditorHeight] = useState<number | null>(readEditorHeight);
  /** 拖动会话：起点指针与起点高度，避免逐帧累加导致像素漂移。 */
  const dragging = useRef<{ startY: number; startHeight: number } | null>(null);
  const shell = useRef<HTMLDivElement>(null);
  const evidence = revision?.analysis ?? revision;
  /** 一个解析器同时喂状态徽标与提示行，避免两处结论不一致。 */
  const statusChip = statusView(evidence);
  const defaults: Record<string, string> = {
    MYSQL: "8.4",
    ORACLE: "19",
    SQLSERVER: "16",
    POSTGRESQL: "16",
  };
  const targetNames: Record<string, string> = {
    MYSQL: "MySQL",
    ORACLE: "Oracle",
    SQLSERVER: "SQL Server",
    POSTGRESQL: "PostgreSQL",
  };
  /**
   * 生成目标候选。
   *
   * <p>顶部按钮与中间按钮共用：两处都是"把左边 SQL 变成右边候选"同一个动作，
   * 各写一份会让状态提示分叉。
   */
  async function analyze() {
    const rev = await request<Revision>(
      "/rewrite/analyze",
      "POST",
      {
        sourceDialect: dialect,
        sourceVersion,
        targetDialect,
        targetVersion,
        targetSchema,
        sql: sourceSql,
        objectType: "AUTO",
      },
      requestKey(),
    );
    await accept(rev);
  }

  /**
   * 统一的改写入口。
   *
   * <p>成功时不再弹「操作完成」模态框：候选、状态徽标和诊断行本身就是结果，
   * 每次改写都要求再点一次「我知道了」会把高频动作变成打断。失败仍走全局错误提示。
   */
  async function runAnalyze() {
    if (busy || !sourceSql.trim()) return;
    setConverting(true);
    try {
      await act(analyze);
    } finally {
      setConverting(false);
    }
  }

  /** ⌘/Ctrl + Enter 是这类工具栏最常用的快捷键，焦点在编辑器里也应当生效。 */
  function onKeyDown(event: React.KeyboardEvent) {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void runAnalyze();
    }
  }

  function invalidateSource() {
    setRevision(undefined);
    setEditBase(undefined);
    setParentRevisionId(undefined);
    setCandidate("");
  }
  async function accept(rev: Revision) {
    setCandidate(rev.candidateSql);
    setRevision(rev);
    setEditBase(rev);
    setParentRevisionId(rev.revisionId);
  }

  /**
   * 提交一个新高度。
   *
   * <p>拖动过程中只更新 state（帧内渲染），落回 localStorage 放到 pointerup：
   * 每次 pointermove 都写存储会让长 SQL 的拖动明显掉帧，而存储里只需要最终值。
   *
   * <p>上下限都取自当前布局：堆叠时下限是 120，用双栏的 240 去夹会比上限还大，
   * min/max 互相抵消，拖出来的高度反而更糟。
   */
  function applyHeight(next: number) {
    const min = stackedPanes() ? STACKED_MIN : EDITOR_MIN;
    setEditorHeight(Math.round(Math.min(maxEditorHeight(), Math.max(min, next))));
  }

  /**
   * 拖动改高。
   *
   * <p>用 window 上的 pointermove/pointerup 而不是把事件挂在把手上：指针一旦快速
   * 移出那条 10px 的手柄，挂在手柄上的监听就收不到 move，拖动会"卡住"。
   * 起点高度在 pointerdown 时快照，位移按 startY 累加，避免逐帧累加误差。
   */
  function startDrag(event: React.PointerEvent<HTMLDivElement>) {
    // 只响应主键，右键/中键在这里没有任何意义。用 > 0 而不是 !== 0：
    // 合成事件（jsdom / 部分辅助技术）可能不带 button，那种情况按主键处理。
    if (event.button > 0) return;
    /**
     * 双击复位要自己判：pointerdown 上的 preventDefault 会掐断 click 序列，
     * 浏览器不会再派发 dblclick，挂在把手上的 onDoubleClick 永远等不到。
     */
    if (event.detail >= 2) {
      resetHeight();
      return;
    }
    event.preventDefault();
    const startHeight = shell.current?.getBoundingClientRect().height ?? defaultEditorHeight();
    dragging.current = { startY: event.clientY, startHeight };
    /** 真的移动过才算拖动；只是点一下不该把高度写进存储。 */
    let moved = false;
    // 抓住指针：拖到窗口外再松手时 pointerup 仍会回到这里，监听不会永久残留。
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // 老浏览器不支持指针捕获，window 上的监听已经能覆盖绝大多数场景。
    }
    const onMove = (move: PointerEvent) => {
      const session = dragging.current;
      if (!session) return;
      if (Math.abs(move.clientY - session.startY) > 0) moved = true;
      applyHeight(session.startHeight + (move.clientY - session.startY));
    };
    const onUp = () => {
      dragging.current = null;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      restoreBody();
      if (!moved) return;
      setEditorHeight((current) => {
        if (current != null) writeEditorHeight(current);
        return current;
      });
    };
    lockBody();
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  /** 键盘可达：方向键按一次 24px（约一行），Home/End 直接到上下限。 */
  function onResizeKey(event: React.KeyboardEvent<HTMLDivElement>) {
    const current = shell.current?.getBoundingClientRect().height ?? defaultEditorHeight();
    // 上下限必须取当前布局口径：堆叠时单块只分到半屏，拿双栏的 min=240 去夹，
    // 会比堆叠的 max 还大，Math.min/max 互相抵消，按键反而变矮。
    const min = stackedPanes() ? STACKED_MIN : EDITOR_MIN;
    const max = maxEditorHeight();
    const step: Record<string, number> = {
      ArrowUp: current - 24,
      ArrowDown: current + 24,
      Home: min,
      End: max,
    };
    if (!(event.key in step)) return;
    event.preventDefault();
    // 键盘路径直接落盘：它不是连续拖拽，没有逐帧写存储的问题。
    // 但写入值必须与 applyHeight 夹过的值一致，否则下次进来会恢复到越界高度。
    const clamped = Math.round(Math.min(max, Math.max(min, step[event.key])));
    applyHeight(clamped);
    writeEditorHeight(clamped);
  }

  /** 双击复位：拉到一半发现没用、又懒得拖回去时，一步回到默认高度。 */
  function resetHeight() {
    setEditorHeight(null);
    // 存储也要清：否则下次进入本页会读回那个被放弃的高度。
    try {
      globalThis.localStorage?.removeItem(EDITOR_HEIGHT_KEY);
    } catch {
      // 同写入：复位失败只影响下次进入本页时的初值。
    }
  }

  /**
   * 点两下手柄即复位。
   *
   * <p>pointerdown 的 preventDefault 会掐断 click 序列，真正的双击在浏览器里
   * 只剩第二次 pointerdown 的 event.detail = 2，所以判断放在 startDrag 开头；
   * onDoubleClick 仍然保留，用于程序化派发 dblclick 的场景（自动化测试、辅助工具）。
   */
  function onHandleDown(event: React.PointerEvent<HTMLDivElement>) {
    startDrag(event);
  }
  return (
    <>
      {/* 锚点直接挂在已有的模式切换条上，不额外加包装层：多一层 div 会插到
          tabpanel 与 .rw-online-slot 之间，而那一层必须是 flex 容器，否则
          .rw-online 的 flex:1 无处可分，在线改写的编辑器高度会退回按内容撑开
          （实测同窗口从 323px 掉到 240px）。 */}
      <div ref={root} className="rw-mode" role="group" aria-label="改写方式">
        <button
          type="button"
          className="rw-mode-btn"
          aria-pressed={view === "online"}
          data-selected={view === "online" ? "true" : undefined}
          onClick={() => setView("online")}
        >
          <BoltIcon />
          在线改写
        </button>
        <button
          type="button"
          className="rw-mode-btn"
          aria-pressed={view === "database"}
          data-selected={view === "database" ? "true" : undefined}
          onClick={() => setView("database")}
        >
          <GridIcon />
          数据库批量改写
        </button>
      </div>
      {view === "database" && (
        <DatabaseBatchPanel state={state} onOpen={() => setView("online")} />
      )}
      {/* 这层包装只为 hidden 切换与键盘事件而存在。它必须参与纵向 flex 链，
          否则 .rw-online 的 flex:1 会在这里断掉，剩余高度全丢，编辑器又退回
          按内容撑开（实测 760px 高的窗口里编辑器只拿到 240px）。 */}
      <div className="rw-online-slot" hidden={view !== "online"} onKeyDown={onKeyDown}>
        <div className="rw-online">
          {/* 只保留「原库类型 → 目标库类型」两个下拉 + 一个主操作。
              版本、Schema 是请求默认值，界面不展示。 */}
          <section className="rw-direction" aria-label="转换方向">
            <label className="rw-field">
              <span>原库类型</span>
              <select
                disabled={busy}
                value={dialect}
                aria-label="源方言"
                onChange={(e) => {
                  setDialect(e.target.value);
                  setSourceVersion(defaults[e.target.value]);
                  invalidateSource();
                }}
              >
                <option value="SQLSERVER">SQL Server</option>
                <option value="ORACLE">Oracle</option>
                <option value="MYSQL">MySQL</option>
                <option value="POSTGRESQL">PostgreSQL</option>
              </select>
            </label>
            <span className="rw-flow" aria-hidden="true">
              <ArrowIcon size={16} />
            </span>
            <label className="rw-field">
              <span>目标库类型</span>
              <select
                disabled={busy}
                value={targetDialect}
                aria-label="目标方言"
                onChange={(e) => {
                  setTargetDialect(e.target.value);
                  setTargetVersion(defaults[e.target.value]);
                  setTargetSchema("");
                  invalidateSource();
                }}
              >
                <option value="POSTGRESQL">PostgreSQL</option>
                <option value="MYSQL">MySQL</option>
                <option value="ORACLE">Oracle</option>
                <option value="SQLSERVER">SQL Server</option>
              </select>
            </label>
            <div className="grow" />
            <button
              type="button"
              className="rw-btn rw-primary rw-run"
              aria-label="改写"
              aria-keyshortcuts="Meta+Enter Control+Enter"
              aria-busy={converting}
              disabled={busy || !sourceSql.trim()}
              title="改写（⌘ + Enter）"
              onClick={() => void runAnalyze()}
            >
              {converting ? <SpinnerIcon /> : <BoltIcon />}
              {converting ? "改写中" : "改写"}
              <kbd className="rw-kbd" aria-hidden="true">
                ⌘↵
              </kbd>
            </button>
          </section>

          <section
            className="rw-workbench"
            aria-label="SQL 改写工作区"
            data-resized={editorHeight == null ? undefined : "true"}
            style={
              editorHeight == null
                ? undefined
                : ({ "--rw-editor-h": `${editorHeight}px` } as React.CSSProperties)
            }
          >
            <div className="rw-panes">
              <article className="rw-pane">
                <header className="rw-pane-head">
                  <div className="rw-pane-title">
                    <h3>原始 SQL</h3>
                    <p>
                      {targetNames[dialect] ?? dialect}
                      {sourceSql.trim()
                        ? ` · ${sourceSql.split("\n").length} 行`
                        : ""}
                    </p>
                  </div>
                  <span className="rw-pane-note">可粘贴多语句</span>
                </header>
                <div className="rw-editor-shell" ref={shell}>
                  <SqlEditor
                    ariaLabel="源 SQL"
                    lineNumbers
                    disabled={busy}
                    value={sourceSql}
                    placeholder="粘贴待改写的 SQL 脚本"
                    onChange={(next) => {
                      setSourceSql(next);
                      invalidateSource();
                    }}
                  />
                </div>
              </article>

              {/* 中间列只表示流向；改写动作始终只有顶部一个入口。 */}
              <div className="rw-divider" aria-hidden="true">
                <span>
                  <ArrowIcon size={14} />
                </span>
              </div>

              <article className="rw-pane">
                <header className="rw-pane-head">
                  <div className="rw-pane-title">
                    <h3>目标 SQL</h3>
                    <p>
                      {targetNames[targetDialect] ?? targetDialect} · 仅候选，不自动执行
                    </p>
                  </div>
                  {/* 面板头不再挂状态徽标：同一条结论（含原因）已经由工作区底部的
                      诊断行给出，两处并列等于把"待复核"重复说一遍，还把标题挤成两行。
                      徽标删掉后结论仍然只有一个来源，不会出现两处判断不一致。 */}
                </header>
                <div className="rw-editor-shell">
                  <SqlEditor
                    ariaLabel="目标候选 DDL"
                    lineNumbers
                    disabled={busy}
                    value={candidate}
                    onChange={(next) => {
                      setCandidate(next);
                      setRevision(undefined);
                    }}
                  />
                  {!candidate.trim() && (
                    <div className="rw-empty" aria-hidden="true">
                      <span>改写后的候选会显示在这里</span>
                      <span className="rw-empty-sub">
                        也可以直接粘贴目标 SQL 手工修改
                      </span>
                    </div>
                  )}
                </div>
              </article>
            </div>
            {/* 把手横跨整块工作区而不是每栏一条：左右两块必须等高，各拖各的
                会让两侧对不齐，反而更难比对候选。 */}
            <div
              className="rw-resize"
              role="separator"
              aria-orientation="horizontal"
              aria-label="拖动调整编辑器高度"
              /* 没拖过时读真实渲染高度：默认高度现在由 flex 分配算出，
                 任何公式都可能与实际排版差几十像素，把手读屏值必须反映真实值。 */
              aria-valuenow={Math.round(
                editorHeight ??
                  shell.current?.getBoundingClientRect().height ??
                  defaultEditorHeight(),
              )}
              aria-valuemin={stackedPanes() ? STACKED_MIN : EDITOR_MIN}
              aria-valuemax={Math.round(maxEditorHeight())}
              tabIndex={0}
              title="拖动调整编辑器高度（双击恢复默认）"
              onPointerDown={onHandleDown}
              onKeyDown={onResizeKey}
              onDoubleClick={resetHeight}
            >
              <span aria-hidden="true" />
            </div>
          </section>

          {statusChip.hint && (
            <p className={`rw-notice ${statusChip.cls || "ok"}`} role="status">
              <strong>{statusChip.label}</strong>
              <span>{statusChip.hint}</span>
            </p>
          )}
        </div>
      </div>
    </>
  );
}
