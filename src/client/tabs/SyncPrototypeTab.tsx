/**
 * 1:1 复刻原型界面 + 真实数据注入。
 *
 * 原型 docs/prototype/sync-redesign.html 是唯一事实来源：CSS/HTML/JS 三块由
 * scripts/extract-prototype.mjs 原样抽出，这里只负责挂载与接数据。
 *
 * 为什么用 eval 而不是插入 <script> 元素：原型脚本用 `var`/`function` 声明了 110 个
 * 顶层函数，而界面里到处是内联 onclick="showView('run')"。这些内联处理器只认全局
 * 作用域。插入 <script> 元素时，在模块化/严格模式下 var 不会落到 window 上，
 * 内联 onclick 会全部失效；eval 在全局作用域执行，行为与直接打开原型页一致。
 *
 * 数据注入方式：原型的对象对齐表由全局 `RESOLVE` 驱动。后端算出的结论替换这个变量后
 * 调 `renderResolve()`，界面其余部分（筛选、批量、步骤推进）完全复用原型逻辑，
 * 不需要在 React 里再实现一遍交互。
 */
import React, { useCallback, useEffect, useRef, useState } from "react";
import { request, type Datasource, type SyncTask, type SyncTaskPage } from "../api.ts";
import {
  buildSyncIntent,
  derivePolicyFromForm,
  type ProtoPolicy,
  type ProtoResolveRow,
  type SyncIntentPayload,
} from "../syncIntent.ts";
import { SYNC_PROTOTYPE_BODY } from "../prototype/syncPrototypeBody.ts";
import { SYNC_PROTOTYPE_SCRIPT } from "../prototype/syncPrototypeScript.ts";
import {
  renderRunDetail,
  renderRunLoading,
  renderRunMetrics,
  renderTaskRows,
  setResolveNotice,
  setRunNotice,
  toProtoReport,
} from "../prototype/syncLiveData.ts";
import prototypeCss from "../prototype/syncPrototype.css";
import {
  injectMappingRules,
  injectRealProtoMetadata,
} from "../syncProtoDataInject.ts";

const STYLE_ID = "sy-proto-style";

/** 后端 /sync/object-resolve 返回的一行。 */
type ResolvedRow = {
  sourceTable: string;
  targetTable: string;
  /** MISS | HIT | COLUMN_MISMATCH | UNKNOWN */
  state: string;
  detail: string;
  targetExists: boolean;
  sourceColumns: number;
  targetColumns: number;
  differences: {
    name: string;
    kind: string;
    sourceType: string | null;
    targetType: string | null;
    detail: string;
  }[];
};

type ResolvePayload = {
  items: ResolvedRow[];
  summary: {
    total: number;
    hit: number;
    miss: number;
    columnMismatch: number;
    unknown: number;
  };
};

/** 原型里 RESOLVE 行需要的形状。 */
type ProtoRow = {
  src: string;
  tgt: string;
  /** 原型内部状态：HIT / MISS / DIFF */
  state: string;
  mode: string;
  srcCols: number;
  tgtCols: number;
  missing: number;
  narrowed: number;
  extra: number;
  /** 列差异明细，供展开后查看 */
  differences: ResolvedRow["differences"];
  detail: string;
};

type Props = {
  state?: {
    sources?: Datasource[];
    /** 总览点击任务后带过来的 taskId */
    focusSyncTask?: string | null;
  };
};

/** 后端的 COLUMN_MISMATCH 在原型里对应 DIFF。 */
function toProtoState(state: string): string {
  if (state === "COLUMN_MISMATCH") return "DIFF";
  return state;
}

/** 服务端预检结论（`/sync/plans` 返回的 findings 项）。 */
type Finding = {
  code: string;
  severity: string;
  message: string;
  field?: string | null;
};

/** GET /sync/capabilities 的展示字段；模式可用性的唯一口径（AGENTS.md 第 18 节）。 */
type SyncCapabilities = {
  engine?: string;
  implementedModes?: string[];
  unsupportedModes?: string[];
  unsupportedReasons?: Record<string, string>;
};

/** 冻结计划的最小快照，用于判定“用户改过范围后旧计划已过期”。 */
type FrozenPlan = {
  id: string;
  status: string;
  signature: string;
  blocking: boolean;
  findings: Finding[];
  /** 提交给后端的原始 DSL，用于把配置预览写成真实值。 */
  intent: SyncIntentPayload;
};

/** 18 节契约：page 从 0 起，pageSize 取 10/20/50，服务端硬上限 100。 */
const TASK_PAGE_SIZE = 50;

function severityChip(severity: string): string {
  const table: Record<string, { label: string; cls: string }> = {
    BLOCKING: { label: "阻断", cls: "danger" },
    APPROVAL: { label: "需审批", cls: "warn" },
    WARNING: { label: "提示", cls: "warn" },
    INFO: { label: "结论", cls: "ok" },
  };
  const item = table[severity] ?? { label: severity || "未知", cls: "ghost" };
  return `<span class="chip ${item.cls}">${escapeHtml(item.label)}</span>`;
}

/** 预检结论区块：只展示后端返回的结论，不在前端重新判定或补一条“通过”。 */
function renderFindings(node: HTMLElement, plan: FrozenPlan | null, message: string): void {
  const step2 = node.querySelector<HTMLElement>("#step-2");
  const body = step2?.querySelector<HTMLElement>(".card-b");
  if (!step2 || !body) return;
  let box = step2.querySelector<HTMLElement>("#sync-precheck");
  if (!box) {
    box = document.createElement("div");
    box.id = "sync-precheck";
    body.prepend(box);
  }
  if (!plan) {
    box.innerHTML =
      `<div class="notice" style="margin:0 0 12px;font-size:12px;line-height:1.6">` +
      `${escapeHtml(message || "尚未生成计划；点击「下一步」会把当前范围提交服务端预检。")}</div>`;
    return;
  }
  const rows = plan.findings.length
    ? plan.findings
        .map(
          (finding) =>
            `<div style="display:flex;gap:8px;align-items:flex-start;padding:5px 0;border-bottom:1px solid var(--line);font-size:12px">` +
            `<span style="flex:0 0 auto">${severityChip(finding.severity)}</span>` +
            `<span class="mono" style="flex:0 0 150px;color:var(--ink-3)">${escapeHtml(finding.code)}</span>` +
            `<span style="color:var(--ink-2);line-height:1.5">${escapeHtml(finding.message)}</span></div>`,
        )
        .join("")
    : `<div style="font-size:12px;color:var(--ink-3);padding:4px 0">预检未发现问题</div>`;
  box.innerHTML =
    `<div class="sect" style="margin:0 0 12px">` +
    `<div class="sect-h"><span>服务端预检</span>` +
    `<span class="sect-n">${plan.blocking ? "存在阻断项，不能创建任务" : "可创建任务"}</span></div>` +
    rows +
    `</div>`;
}

/**
 * 任务列表分页器。
 *
 * 18 节要求服务端分页且分页器以响应里的 total 为准；原型的任务区没有分页控件，
 * 这里在真实行渲染之后追加，翻页只改 page，由数据 effect 重新请求。
 */
function renderPager(
  view: HTMLElement,
  page: number,
  total: number,
  onPage: (next: number) => void,
): void {
  const container = view.querySelector<HTMLElement>(".card > div:last-child");
  if (!container) return;
  container.querySelector("#sync-pager")?.remove();
  const pages = Math.max(1, Math.ceil(total / TASK_PAGE_SIZE));
  if (pages <= 1) return;
  const bar = document.createElement("div");
  bar.id = "sync-pager";
  bar.style.cssText =
    "display:flex;align-items:center;gap:8px;justify-content:flex-end;padding:10px 2px;font-size:12px;color:var(--ink-3)";
  const previous = document.createElement("button");
  previous.className = "btn sm";
  previous.textContent = "上一页";
  previous.disabled = page <= 0;
  previous.addEventListener("click", () => onPage(page - 1));
  const next = document.createElement("button");
  next.className = "btn sm";
  next.textContent = "下一页";
  next.disabled = page >= pages - 1;
  next.addEventListener("click", () => onPage(page + 1));
  const label = document.createElement("span");
  label.textContent = `第 ${page + 1} / ${pages} 页 · 共 ${total} 条`;
  bar.append(previous, label, next);
  container.appendChild(bar);
}

/** 任务动作的中文名；未列出的动作原样显示。 */
function actionLabel(action: string): string {
  return (
    {
      start: "启动",
      cancel: "取消",
      pause: "暂停",
      resume: "恢复",
      verify: "块哈希校验",
      redo: "重跑失败表",
    }[action] ?? action
  );
}

/** 后端声明被阻断的动作，按动作名索引，供界面置灰并显示原因。 */
function blockedActionsOf(task: SyncTask): Map<string, { action: string; code: string; message: string }> {
  return new Map((task.blockedActions ?? []).map((item) => [item.action, item]));
}

/**
 * 详情抽屉里的真实动作条。
 *
 * 只显示后端 allowedActions 允许的动作；blockedActions 逐条置灰并带上后端原因，
 * 这样“暂停/取消没做”是一句可读的说明，而不是一个点了没反应的按钮。
 * 同一动作同时出现在两个集合时以 blocked 为准，避免出现一个可点、一个置灰的重复按钮。
 */
export function renderTaskActions(
  body: HTMLElement,
  task: SyncTask,
  handlers: {
    act: (taskId: string, action: string) => Promise<unknown>;
    verify: (taskId: string) => Promise<void>;
    redo: (taskId: string) => Promise<void>;
  },
): void {
  const host = body.querySelector<HTMLElement>(".det") ?? body;
  host.querySelector(".sync-real-actions")?.remove();
  const bar = document.createElement("div");
  bar.className = "sync-real-actions";
  bar.style.cssText =
    "display:flex;gap:8px;flex-wrap:wrap;align-items:center;padding:10px 14px;border-bottom:1px solid var(--line)";
  const button = (label: string, run: (() => void) | null, hint = "") => {
    const element = document.createElement("button");
    element.className = "btn sm";
    element.textContent = label;
    element.title = hint;
    element.disabled = !run;
    if (run) element.addEventListener("click", run);
    bar.appendChild(element);
  };
  const blocked = blockedActionsOf(task);
  const allowed = (task.allowedActions ?? []).filter(
    (action) =>
      action !== "requestApproval" && action !== "approve" && !blocked.has(action),
  );
  if (allowed.includes("start"))
    button("启动", () => void handlers.act(task.taskId, "start"));
  if (allowed.includes("pause"))
    button("暂停", () => void handlers.act(task.taskId, "pause"));
  if (allowed.includes("resume"))
    button("恢复", () => void handlers.act(task.taskId, "resume"));
  if (allowed.includes("cancel"))
    button("取消", () => void handlers.act(task.taskId, "cancel"));
  button("块哈希校验", () => void handlers.verify(task.taskId));
  if (task.status === "FAILED")
    button("重跑失败表", () => void handlers.redo(task.taskId));
  for (const item of blocked.values()) {
    if (item.action === "requestApproval" || item.action === "approve") continue;
    button(`${actionLabel(item.action)}（不可用）`, null, item.message);
  }
  host.prepend(bar);
}

/** 第③步创建成功后出现「启动任务」；启动按钮只对刚创建的任务出现一次。 */
function injectStartButton(
  node: HTMLElement,
  taskId: string,
  onStart: () => void,
): HTMLButtonElement | null {
  const create = node.querySelector<HTMLButtonElement>("#btn-create");
  if (!create || !create.parentElement) return null;
  create.parentElement.querySelector("#sync-start-created")?.remove();
  const start = document.createElement("button");
  start.id = "sync-start-created";
  start.className = "btn primary";
  start.style.marginLeft = "8px";
  start.textContent = "启动任务";
  start.addEventListener("click", () => {
    start.disabled = true;
    start.textContent = "启动中…";
    onStart();
  });
  create.parentElement.appendChild(start);
  create.title = `任务 ${taskId} 已创建`;
  return start;
}

/** 稳定的短哈希：把可能很长的计划签名压成符合幂等键长度限制的片段。 */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function toProtoRow(row: ResolvedRow): ProtoRow {
  const missing = row.differences.filter((d) => d.kind === "MISSING").length;
  const narrowed = row.differences.filter((d) => d.kind === "NARROWED").length;
  const extra = row.differences.filter((d) => d.kind === "EXTRA").length;
  return {
    src: row.sourceTable,
    tgt: row.targetExists ? row.targetTable : "",
    state: toProtoState(row.state),
    mode: "",
    srcCols: row.sourceColumns,
    tgtCols: row.targetColumns,
    missing,
    narrowed,
    extra,
    differences: row.differences,
    detail: row.detail,
  };
}

export function SyncPrototypeTab({ state }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const booted = useRef(false);
  const sources = state?.sources;
  /** 真实任务列表；未加载完成前是 null，用来区分"还没读到"和"确实是空"。 */
  const [tasks, setTasks] = useState<SyncTask[] | null>(null);
  /** 任务 id → 计划模式。列表接口不带 mode，需要从计划里补。 */
  const [planModes, setPlanModes] = useState<Map<string, string>>(new Map());
  /** 任务列表读取错误（显示在 run 视图）。 */
  const [error, setError] = useState<string>("");
  /**
   * 对象对齐错误（显示在 new 视图）。必须与列表错误分开：两者发生在不同视图，
   * 共用一个 state 会让后发生的覆盖前一个，被覆盖的那一侧就静默无提示。
   */
  const [resolveError, setResolveError] = useState<string>("");
  /**
   * 原型脚本是否已经在全局就绪。
   *
   * 必须用 state 而不是只用 ref：ref 改动不触发重渲染，而"就绪"是其它 effect
   * 要不要工作的前提条件。用 ref 时，挂载顺序恰好让数据 effect 先跑（booted
   * 还是 false 直接 return）、随后 booted 被置 true，但没人重新触发它们 ——
   * 页面就永远停在原型自带的演示数据上。
   */
  const [ready, setReady] = useState(false);
  /** 服务端预检结论与当前冻结计划；`null` 表示还没预检或范围已变化。 */
  const planRef = useRef<FrozenPlan | null>(null);
  /** 创建/启动/校验等写操作的错误，显示在原型容器上方，不写进原型演示区。 */
  const [actionError, setActionError] = useState("");
  /** 任务列表分页（18 节：服务端分页，不在前端切片）。 */
  const [page, setPage] = useState(0);
  const [total, setTotal] = useState(0);
  /** 数据变更后触发任务列表重载。 */
  const [tick, setTick] = useState(0);
  /** 引擎能力，来自 /sync/capabilities；创建预览不允许写死。 */
  const [engine, setEngine] = useState("");
  /** 同一份能力载荷；模式卡片 chips 依此渲染，不在前端推断可用性。 */
  const [caps, setCaps] = useState<SyncCapabilities | null>(null);
  const engineRef = useRef("");
  engineRef.current = engine;
  /** 最新一次渲染可见的任务列表，供热键回调使用（回调装一次，不能捕获旧值）。 */
  const latest = useRef({ sources, tasks, page, total });
  latest.current = { sources, tasks, page, total };

  /** 写操作统一的错误出口：只在这里改 actionError，避免多处覆盖。 */
  const fail = useCallback((failure: unknown) => {
    setActionError(failure instanceof Error ? failure.message : String(failure));
  }, []);

  const refresh = useCallback(() => setTick((value) => value + 1), []);

  /**
   * 对真实任务执行一个生命周期动作。
   *
   * 先读详情取 revision 做乐观锁：界面上的任务行可能已经落后于后端，
   * 用列表里的旧 revision 提交会被 CAS 拒绝。
   */
  const act = useCallback(
    async (taskId: string, action: string): Promise<SyncTask | null> => {
      setActionError("");
      try {
        const detail = await request<SyncTask>(
          `/sync/tasks/${encodeURIComponent(taskId)}`,
          "GET",
        );
        const updated = await request<SyncTask>(
          `/sync/tasks/${encodeURIComponent(taskId)}/${action}`,
          "POST",
          { expectedVersion: detail.revision, confirmed: action === "start" ? true : undefined },
          `act-${action}-${Date.now()}`,
          action === "start" ? 30 * 60_000 : 65_000,
        );
        refresh();
        return updated;
      } catch (failure) {
        fail(failure);
        return null;
      }
    },
    [fail, refresh],
  );

  /** 正在冻结中的计划：连点「下一步」只能产生一份计划。 */
  const planInFlight = useRef<Promise<FrozenPlan> | null>(null);

  /**
   * 冻结（或复用）当前范围对应的计划。
   *
   * 计划与提交内容哈希绑定，所以“用户改过范围”必须重新冻结：这里用构造器的签名
   * 判断，而不是监听每个控件的 change —— 原型有 30 多个会改变范围的入口，
   * 逐个挂监听必然漏。
   */
  const ensurePlan = useCallback(async (): Promise<FrozenPlan> => {
    if (planInFlight.current) return planInFlight.current;
    const work = (async () => {
      const win = window as unknown as {
        SRC?: string;
        TGT?: string;
        MODE_PANEL?: string;
        RESOLVE?: ProtoResolveRow[];
        POLICY?: ProtoPolicy;
      };
      const list = latest.current.sources ?? [];
      const source = list.find((item) => shortCode(item.type) === win.SRC);
      const candidates = list.filter((item) => shortCode(item.type) === win.TGT);
      const target = candidates.find((item) => item.id !== source?.id) ?? candidates[0];
      if (!source || !target)
        throw new Error("端点未配对：请先在「数据源」中添加源与目标实例");
      // 「逐表水位」是用户直接看到的输入，但原型脚本只把「增量策略」弹窗写进 POLICY。
      // 不把可见行读回来，用户改了水位却按默认值冻结计划，属于静默错配。
      const policy = derivePolicyFromForm(
        host.current,
        win.MODE_PANEL ?? "p-full",
        win.RESOLVE ?? [],
        win.POLICY,
      );
      const built = buildSyncIntent({
        source,
        target,
        modePanel: win.MODE_PANEL ?? "p-full",
        rows: win.RESOLVE ?? [],
        policy,
      });
      if (!built.ok) throw new Error(built.reason);
      if (planRef.current?.signature === built.signature) return planRef.current;

      const created = await request<{
        planId?: string;
        status?: string;
        findings?: Finding[];
      }>(
        "/sync/plans",
        "POST",
        built.intent,
        // 同一份范围重复提交要复用同一把幂等键：连点两次「下一步」只会冻结一份计划。
        `plan-${fnv1a(built.signature)}`,
      );
      const findings = created?.findings ?? [];
      const plan: FrozenPlan = {
        id: String(created?.planId ?? ""),
        status: String(created?.status ?? ""),
        signature: built.signature,
        blocking:
          created?.status === "PRECHECK_FAILED" ||
          findings.some((finding) => finding.severity === "BLOCKING"),
        findings,
        intent: built.intent,
      };
      planRef.current = plan;
      return plan;
    })();
    planInFlight.current = work.finally(() => {
      planInFlight.current = null;
    });
    return planInFlight.current;
  }, []);

  // 样式只注入一次。原型 CSS 已全部限定在 .sy-proto 下，不会串到工作台的 .card/.tbl。
  useEffect(() => {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = prototypeCss as unknown as string;
    document.head.appendChild(style);
  }, []);

  useEffect(() => {
    const node = host.current;
    if (!node) return;

    node.innerHTML = SYNC_PROTOTYPE_BODY;
    // 必须在 DOM 就位后执行：脚本末尾会立刻跑一遍 render* 初始化。
    //
    // 必须用 window.eval，不能用 new Function(...)()：原型脚本用顶层 var/function
    // 声明了 ~110 个符号（showView、openRunDetail、renderResolve、RESOLVE、TASKS…），
    // 而界面到处是内联 onclick="showView('run')"。new Function 的函数体会创建自己的
    // 作用域，var/function 声明留在里面，**一个都不会成为全局**——实测执行后
    // window.showView === undefined，内联点击全部失效，外部注入也拿不到 RESOLVE。
    // window.eval 在全局作用域求值，声明直接落到 window 上，与直接打开原型页一致。
    try {
      window.eval(SYNC_PROTOTYPE_SCRIPT);
      // 脚本初始化会把原型自带的演示任务与指标渲染出来；数据接口返回前必须先换成加载态，
      // 否则页面会短暂显示 task-3748…5b / 184,210 行这类假数据。
      const runView = node.querySelector<HTMLElement>("#view-run");
      if (runView) renderRunLoading(runView);
      const count = node.querySelector<HTMLElement>(".views .cnt");
      if (count) count.textContent = "—";
      booted.current = true;
      setReady(true);
    } catch (failure) {
      // 界面结构已经注入，即使脚本异常也要让人看见问题而不是白屏
      console.error("sync prototype script failed", failure);
    }

    return () => {
      node.innerHTML = "";
      booted.current = false;
      setReady(false);
    };
  }, []);

  // 把真实数据源同步到原型的端点下拉，让人看到的是自己的工作台而不是演示库
  useEffect(() => {
    if (!ready || !sources?.length) return;
    const win = window as unknown as {
      ENDS?: Record<string, unknown>;
      renderEndMeta?: (side: string) => void;
    };
    if (win.ENDS) {
      // 原型用 SRC/TGT 两个短码索引 ENDS；这里按数据源类型回填真实主机与库名。
      // label 保留数据库类型（renderEndMeta 的品牌芯片），实例名只出现在下拉里，
      // 避免「下拉 + 元信息芯片」两处重复展示同一串实例名。
      for (const ds of sources) {
        const key = shortCode(ds.type);
        if (!key || !win.ENDS[key]) continue;
        const meta = win.ENDS[key] as Record<string, unknown>;
        meta.host = `${ds.host}:${ds.port}`;
        meta.db2 = ds.databaseName;
      }
      win.renderEndMeta?.("src");
      win.renderEndMeta?.("tgt");
    }
  }, [sources, ready]);

  // 映射规则页按数据库类型取默认规则，与「有没有数据源实例」无关，因此单独安装一次。
  useEffect(() => {
    if (!ready || !host.current) return;
    injectMappingRules(host.current);
  }, [ready]);

  // 用真实元数据覆盖原型第①步的假数据（端点实例名、表清单、库/Schema、规则数），
  // 再调原型自身渲染函数重绘 —— 视觉与交互仍是原型 1:1，只换数据源。
  // 即使一个数据源都没配也要执行：端点下拉需要从 pg-source-01 这类演示名改成
  // 「未配置数据源」，规则数也应读取真实总数而不是保留原型写死的 28。
  useEffect(() => {
    if (!ready || !host.current) return;
    let stopped = false;
    void injectRealProtoMetadata(host.current, sources ?? []).then((summary) => {
      if (stopped) return;
      void summary;
    });
    return () => {
      stopped = true;
    };
  }, [sources, ready]);

  // 真实对象对齐：源与目标数据源就绪后调用后端，替换原型的演示 RESOLVE
  useEffect(() => {
    if (!ready) return;
    const win = window as unknown as {
      SRC?: string;
      TGT?: string;
      RESOLVE?: ProtoRow[];
      renderResolve?: () => void;
      syncSplitHint?: () => void;
    };
    // 原型用 SRC/TGT 短码（PG/MYSQL/ORACLE/MSSQL）表示端点选择器，不是具体实例。
    // 同类型有多个实例时，端点选择器分不出是哪一个 —— 这时不能"取第一个"就当成源和目标：
    // 唯一的 PG 实例会被同时选成两端，链路直接失效却看不出原因（原型留着 public.orders
    // 那批演示行）。这里按"源取第一个、目标取第一个不等于源的实例"来配对，并把无法配对
    // 的原因如实写进提示条，绝不静默保留演示数据。
    const sourcesOfType = (code?: string) =>
      (sources ?? []).filter((ds) => shortCode(ds.type) === code);
    const sourceCandidates = sourcesOfType(win.SRC);
    const targetCandidates = sourcesOfType(win.TGT);
    const source = sourceCandidates[0];
    const target =
      targetCandidates.find((ds) => ds.id !== source?.id) ?? targetCandidates[0];

    const clearAndExplain = (reason: string) => {
      // 清空演示行：留着它们等于让人以为"库里真有 public.orders"
      win.RESOLVE = [];
      win.renderResolve?.();
      // 分片预览独立于 renderResolve：它由 syncSplitHint() 读 RESOLVE 现算。
      // 不重新调用的话，清空 RESOLVE 之后预览仍挂着上一轮的表名（实测如此，
      // 页面看起来就像"还有 public.orders"）。
      win.syncSplitHint?.();
      setResolveError(reason);
    };

    if (!source || !target) {
      clearAndExplain(
        `端点未配对：当前没有${win.SRC ? "" : "源"}${win.TGT ? "" : "目标"}端点对应的数据源。` +
          `请先在「数据源」里添加，再回到迁移页选择。`,
      );
      return;
    }
    if (source.id === target.id) {
      clearAndExplain(
        `源与目标是同一个数据源（${source.name}）。同库自迁移没有意义，` +
          `请为目标端点添加另一个数据源后重新选择。`,
      );
      return;
    }
    // 表清单不能来自原型的 RESOLVE（那是演示数据）。先清空再按真实元数据取。
    let stopped = false;
    void (async () => {
      try {
        const objects = await request<{ items: { name: string; schema?: string }[] }>(
          `/datasources/${encodeURIComponent(source.id)}/objects?page=0&pageSize=50`,
          "GET",
        );
        if (stopped) return;
        const items = objects?.items ?? [];
        const tables = items
          .filter((o) => !o.name.includes(" ")) // 过滤视图/函数等非表对象占位
          .slice(0, 20)
          .map((o) => ({
            sourceTable: o.schema ? `${o.schema}.${o.name}` : o.name,
            targetTable: o.schema ? `${o.schema}.${o.name}` : o.name,
          }));
        if (tables.length === 0) {
          clearAndExplain(`源数据源 ${source.name} 里没有可对齐的表。`);
          return;
        }
        const payload = await request<ResolvePayload>(
          "/sync/object-resolve",
          "POST",
          {
            sourceId: source.id,
            targetId: target.id,
            tables,
          },
        );
        if (stopped || !payload?.items) return;
        win.RESOLVE = payload.items.map(toProtoRow);
        win.renderResolve?.();
        win.syncSplitHint?.();
        setResolveError("");
      } catch (failure) {
        if (stopped) return;
        clearAndExplain(
          `对象对齐读取失败：${
            failure instanceof Error ? failure.message : String(failure)
          }。列表已清空，未显示任何演示数据。`,
        );
      }
    })();
    return () => {
      stopped = true;
    };
  }, [sources, ready]);

  // 真实任务列表：替换原型里 task-3748…5b / 184,210 行那批演示行。
  // 分页必须走服务端（18 节）：客户端只认识 items/total/page，不切片、不估算总数。
  useEffect(() => {
    if (!ready) return;
    let stopped = false;
    void (async () => {
      try {
        const raw = await request<SyncTaskPage | SyncTask[]>(
          `/sync/tasks?page=${page}&pageSize=${TASK_PAGE_SIZE}`,
          "GET",
        );
        if (stopped) return;
        const items = Array.isArray(raw) ? raw : (raw.items ?? []);
        const count = Array.isArray(raw) ? items.length : (raw.total ?? items.length);
        // 末页被删空时回退到最后一个有数据的页，而不是停在空页（18 节）。
        const lastPage = Math.max(0, Math.ceil(count / TASK_PAGE_SIZE) - 1);
        if (items.length === 0 && count > 0 && page > lastPage) {
          setPage(lastPage);
          return;
        }
        setTasks(items);
        setTotal(count);
        setError("");
        // 模式下挂在计划体里，列表不带。并发取，失败的个别任务不影响其它行渲染。
        const modes = new Map<string, string>();
        await Promise.all(
          items.map(async (task) => {
            try {
              const plan = await request<{ plan?: { mode?: string } }>(
                `/sync/plans/${encodeURIComponent(task.planId)}`,
                "GET",
              );
              const mode = plan?.plan?.mode;
              if (mode) modes.set(task.taskId, mode);
            } catch {
              // 单个计划读不到就留空，界面显示 "—" 而不是猜模式
            }
          }),
        );
        if (stopped) return;
        setPlanModes(modes);
      } catch (failure) {
        if (stopped) return;
        setTasks([]);
        setError(
          `同步任务读取失败：${
            failure instanceof Error ? failure.message : String(failure)
          }。已清空列表，未显示任何演示数据。`,
        );
      }
    })();
    return () => {
      stopped = true;
    };
  }, [ready, page, tick]);

  // 把真实任务写进 run 视图：指标卡、任务行、失败提示、分页器
  useEffect(() => {
    const node = host.current;
    if (!node || !ready || tasks === null) return;
    const view = node.querySelector<HTMLElement>("#view-run");
    if (!view) return;
    renderRunMetrics(view, tasks);
    renderTaskRows(view, tasks, planModes);
    setRunNotice(view, error);
    renderPager(view, page, total, (next) => setPage(next));
    // 「任务运行」标签上的计数必须来自服务端 total，不能沿用原型写死的 4。
    const count = node.querySelector<HTMLElement>(".views .cnt");
    if (count) count.textContent = String(total);
    // 对象对齐的提示挂在 new 视图，与任务列表错误分开
    const newView = node.querySelector<HTMLElement>("#view-new");
    if (newView) setResolveNotice(newView, resolveError);
  }, [tasks, planModes, error, resolveError, ready, page, total]);

  const verifyTask = useCallback(
    async (taskId: string) => {
      setActionError("");
      try {
        await request(
          `/sync/tasks/${encodeURIComponent(taskId)}/verify`,
          "POST",
          { run: true },
          `verify-${Date.now()}`,
          10 * 60_000,
        );
        refresh();
      } catch (failure) {
        fail(failure);
      }
    },
    [fail, refresh],
  );

  const redoTask = useCallback(
    async (taskId: string) => {
      setActionError("");
      try {
        await request(
          "/sync/tasks",
          "POST",
          { rerunFailedFrom: taskId },
          `redo-${Date.now()}`,
        );
        refresh();
      } catch (failure) {
        fail(failure);
      }
    },
    [fail, refresh],
  );

  // 引擎能力只来自后端探测；拿不到就保持“运行时未就绪”，不写死一个引擎名。
  useEffect(() => {
    if (!ready) return;
    let stopped = false;
    void request<SyncCapabilities>("/sync/capabilities")
      .then((payload) => {
        if (stopped) return;
        setEngine(payload?.engine ?? "");
        setCaps(payload ?? null);
      })
      .catch(() => {
        // 探测失败保持未就绪文案；caps 维持 null，模式卡片显示「未确认」
        setCaps(null);
      });
    return () => {
      stopped = true;
    };
  }, [ready]);

  /**
   * 模式卡片的可用性只来自 /sync/capabilities：implementedModes 放行「可用」，
   * unsupportedModes 置灰并挂后端原因（CDC 当前必然未开放）。
   * 契约形状拿不到时降级为「未确认」——不自行推断，也不保留演示性的「可用」。
   * renderModeChips 由原型脚本提供（见 docs/prototype/sync-redesign.html）。
   */
  useEffect(() => {
    if (!ready) return;
    const win = window as unknown as {
      MODE_AVAIL?: Record<string, { ok?: boolean; unknown?: boolean; reason?: string }>;
      renderModeChips?: () => void;
      __MODE_FIXED__?: boolean;
      MODE_PANEL?: string;
      pickMode?: (element: HTMLElement, panel: string) => void;
    };
    if (!win.MODE_AVAIL) return;
    const implemented = new Set(caps?.implementedModes ?? []);
    const reasons = caps?.unsupportedReasons ?? {};
    const known =
      Array.isArray(caps?.implementedModes) || Array.isArray(caps?.unsupportedModes);
    const modeByPanel: Record<string, string> = {
      "p-full": "FULL",
      "p-incr": "CONDITION_INCREMENTAL",
      "p-cdc": "CDC",
    };
    for (const [panel, mode] of Object.entries(modeByPanel)) {
      if (!known) win.MODE_AVAIL[panel] = { unknown: true, reason: "无法读取 /sync/capabilities" };
      else if (implemented.has(mode)) win.MODE_AVAIL[panel] = { ok: true };
      else win.MODE_AVAIL[panel] = { ok: false, reason: reasons[mode] ?? "运行时未就绪" };
    }
    // 之后的 pickEnd 不再用演示推导覆盖真实口径
    win.__MODE_FIXED__ = true;
    // 选中态一旦落在未开放模式上，renderModeChips 会一直显示「当前」且不禁用按钮，
    // 用户仍能冻结一个能力接口明确不放行的计划。把选中态拉回全量再渲染。
    const current = win.MODE_PANEL;
    if (current && win.MODE_AVAIL[current]?.ok === false) {
      const full = host.current?.querySelector<HTMLElement>("#mode-full");
      if (full && typeof win.pickMode === "function") win.pickMode(full, "p-full");
    }
    win.renderModeChips?.();
  }, [caps, ready]);

  useEffect(() => {
    const node = host.current;
    if (!node || !ready || !engine) return;
    const element = node.querySelector<HTMLElement>("#cv-engine");
    if (element) element.textContent = engine === "NONE" ? "运行时未就绪" : engine;
  }, [engine, ready]);

  /**
   * 把原型的「下一步 / 创建 / 启动 / 行菜单」接到真实接口。
   *
   * 原型脚本本身没有网络调用（0 处 fetch/XHR），第③步的 createTaskNow 会直接
   * 生成 `task-时间戳` 这样的假任务号。这里覆盖这些全局函数：界面交互仍归原型，
   * 但每一个写操作都必须真正落到 /sync/plans 与 /sync/tasks 上。
   */
  useEffect(() => {
    if (!ready) return;
    const node = host.current;
    if (!node) return;
    const win = window as unknown as Record<string, any>;

    const setText = (id: string, text: string) => {
      const element = node.querySelector<HTMLElement>(`#${id}`);
      if (element) element.textContent = text;
    };
    const applyPreview = (plan: FrozenPlan | null) => {
      const engineName = engineRef.current;
      setText(
        "cv-engine",
        engineName && engineName !== "NONE" ? engineName : "运行时未就绪",
      );
      if (!plan) return;
      setText(
        "cv-read",
        `tables=${plan.intent.tables.length} · columns=全部 · objectTypes=TABLE`,
      );
      setText(
        "cv-write-cfg",
        `write_mode=${plan.intent.mode} · splits=1 · batch_rows=${String(
          plan.intent.runtime.batchRows ?? 2000,
        )}`,
      );
    };

    const previous = {
      nextStep: win.nextStep as ((target: number) => void) | undefined,
      railGo: win.railGo as ((target: number) => void) | undefined,
      createTaskNow: win.createTaskNow as (() => void) | undefined,
      doStart: win.doStart as ((id: string) => void) | undefined,
      taskMenu: win.taskMenu as
        | ((event: MouseEvent, id: string, view: string) => void)
        | undefined,
      renderCreatePreview: win.renderCreatePreview as
        | ((count: { ALL: number }, left: number) => void)
        | undefined,
    };

    const guard = async (target: number) => {
      // 先过原型的本地判定，避免范围还没选好就白白冻结一份计划。
      if (target >= 2) {
        const scope = win.step1Verdict?.() as { ok?: boolean; msg?: string } | undefined;
        if (scope && !scope.ok) throw new Error(scope.msg || "范围未就绪");
        const plan = await ensurePlan();
        renderFindings(node, plan, "");
        applyPreview(plan);
      }
      if (target >= 3) {
        const resolve = win.step2Verdict?.() as { ok?: boolean; msg?: string } | undefined;
        if (resolve && !resolve.ok) throw new Error(resolve.msg || "存在待处置对象");
        if (planRef.current?.blocking)
          throw new Error("服务端预检存在阻断项，不能创建任务");
      }
    };

    win.nextStep = (target: number) => {
      if (target < 2) {
        previous.nextStep?.(target);
        return;
      }
      void (async () => {
        try {
          setActionError("");
          await guard(target);
          previous.nextStep?.(target);
        } catch (failure) {
          // 错误由 fail() 统一弹窗，这里不再叠一层 toast：同一条消息
          // 同时出现两次，会让人以为失败了两个地方。
          fail(failure);
        }
      })();
    };

    win.railGo = (target: number) => {
      if (target <= (win.MAX_STEP ?? 1)) {
        previous.railGo?.(target);
        return;
      }
      void (async () => {
        try {
          setActionError("");
          await guard(target);
          previous.railGo?.(target);
        } catch (failure) {
          // 错误由 fail() 统一弹窗，这里不再叠一层 toast：同一条消息
          // 同时出现两次，会让人以为失败了两个地方。
          fail(failure);
        }
      })();
    };

    win.createTaskNow = () => {
      void (async () => {
        try {
          setActionError("");
          const plan = planRef.current ?? (await ensurePlan());
          if (plan.blocking) throw new Error("服务端预检存在阻断项，不能创建任务");
          const task = await request<SyncTask>(
            "/sync/tasks",
            "POST",
            { planId: plan.id, expectedPlanVersion: null },
            // 一次计划只创建一个任务；重复点击返回同一个任务而不是再建一个。
            `task-${plan.id}`,
          );
          win.CURRENT_TASK_ID = task.taskId;
          // 原型把「任务已创建」写在三个固定节点上，这里照抄结构、只换真实任务号。
          setText("create-task-id", task.taskId);
          const done = node.querySelector<HTMLElement>("#create-done");
          const ready = node.querySelector<HTMLElement>("#create-ready");
          const empty = node.querySelector<HTMLElement>("#create-empty");
          const chip = node.querySelector<HTMLElement>("#create-chip");
          if (done) done.style.display = "block";
          if (ready) ready.style.display = "none";
          if (empty) empty.style.display = "none";
          if (chip) {
            chip.textContent = "已创建";
            chip.className = "chip ok";
          }
          previous.renderCreatePreview?.({ ALL: plan.intent.tables.length }, 0);
          applyPreview(plan);
          const startButton = injectStartButton(node, task.taskId, () =>
            void act(task.taskId, "start"),
          );
          if (startButton) startButton.disabled = false;
          // 新任务在列表第一页；停在第 3 页会让用户以为没创建成功。
          setPage(0);
          refresh();
          win.toast?.(`任务已创建：${task.taskId}`);
        } catch (failure) {
          // 错误由 fail() 统一弹窗，这里不再叠一层 toast：同一条消息
          // 同时出现两次，会让人以为失败了两个地方。
          fail(failure);
        }
      })();
    };

    win.doStart = (taskId: string) => {
      void (async () => {
        const updated = await act(taskId, "start");
        win.closeCfm?.();
        if (updated) {
          win.toast?.("启动指令已提交");
          refresh();
        }
      })();
    };

    win.renderCreatePreview = (count: { ALL: number }, left: number) => {
      previous.renderCreatePreview?.(count, left);
      applyPreview(planRef.current);
    };

    win.taskMenu = (event: MouseEvent, taskId: string, view: string) => {
      event?.preventDefault?.();
      event?.stopPropagation?.();
      node.ownerDocument.querySelectorAll(".sync-real-menu").forEach((item) => item.remove());
      const menu = document.createElement("div");
      menu.className = "sync-real-menu";
      menu.style.cssText =
        "position:fixed;z-index:90;min-width:210px;background:#fff;border:1px solid var(--line);" +
        "border-radius:8px;box-shadow:0 8px 24px rgba(15,23,42,.16);padding:4px";
      let left = Number(event?.clientX ?? 40);
      let top = Number(event?.clientY ?? 40);
      left = Math.max(8, Math.min(left, window.innerWidth - 230));
      top = Math.max(8, Math.min(top, window.innerHeight - 260));
      menu.style.left = `${left}px`;
      menu.style.top = `${top}px`;
      node.ownerDocument.body.appendChild(menu);
      const close = () => menu.remove();
      setTimeout(
        () => node.ownerDocument.addEventListener("click", close, { once: true }),
        0,
      );

      const item = (label: string, run: (() => void) | null, hint = "") => {
        const button = document.createElement("button");
        button.textContent = label;
        button.title = hint;
        button.disabled = !run;
        button.style.cssText =
          "display:block;width:100%;text-align:left;padding:6px 8px;font-size:12px;border:0;" +
          "background:none;border-radius:6px;cursor:" +
          (run ? "pointer" : "not-allowed") +
          ";color:" +
          (run ? "var(--ink)" : "var(--ink-4)");
        if (run) button.addEventListener("click", () => {
          close();
          run();
        });
        menu.appendChild(button);
      };

      item("详情", () => win.openRunDetail?.(taskId, view));
      void (async () => {
        try {
          const detail = await request<SyncTask>(
            `/sync/tasks/${encodeURIComponent(taskId)}`,
            "GET",
          );
          const blocked = blockedActionsOf(detail);
          const allowed = (detail.allowedActions ?? []).filter(
            (action) =>
              action !== "requestApproval" && action !== "approve" && !blocked.has(action),
          );
          if (allowed.includes("start"))
            item("启动", () => void act(taskId, "start"));
          if (allowed.includes("pause"))
            item("暂停", () => void act(taskId, "pause"));
          if (allowed.includes("resume"))
            item("恢复", () => void act(taskId, "resume"));
          if (allowed.includes("cancel"))
            item("取消", () => void act(taskId, "cancel"));
          item("块哈希校验", () => void verifyTask(taskId));
          if (detail.status === "FAILED")
            item("重跑失败表", () => void redoTask(taskId));
          // 未实现或当前引擎不支持的动作如实置灰并给出后端原因，不隐藏成“没有这个功能”。
          for (const entry of blocked.values()) {
            if (entry.action === "requestApproval" || entry.action === "approve") continue;
            item(`${actionLabel(entry.action)}（不可用）`, null, entry.message);
          }
        } catch (failure) {
          item("读取任务失败", null, String(failure));
        }
      })();
    };

    // 「重新预检」在原型里是 alert('已重新预检')，改成真的重新冻结计划。
    const recheck = node.querySelector<HTMLButtonElement>("#step-2 .card-h button");
    if (recheck)
      recheck.onclick = () => {
        planRef.current = null;
        void (async () => {
          try {
            setActionError("");
            const plan = await ensurePlan();
            renderFindings(node, plan, "");
            applyPreview(plan);
            win.toast?.(plan.blocking ? "预检存在阻断项" : "重新预检完成");
          } catch (failure) {
            fail(failure);
          }
        })();
      };
    // 原型把「同名对象全部覆盖」写成 DROP + 重建；执行层不会 DROP 已有对象，
    // 保留这个措辞会让用户以为点了就会删表。
    node.querySelectorAll<HTMLButtonElement>("#step-2 .rs-bar button").forEach((button) => {
      if (button.textContent?.includes("DROP")) {
        button.textContent = "同名对象全部覆盖（按目标新建，不执行 DROP）";
        button.title = "执行层不会删除已存在的目标对象";
      }
    });

    return () => {
      win.nextStep = previous.nextStep;
      win.railGo = previous.railGo;
      win.createTaskNow = previous.createTaskNow;
      win.doStart = previous.doStart;
      win.taskMenu = previous.taskMenu;
      win.renderCreatePreview = previous.renderCreatePreview;
    };
  }, [ready, ensurePlan, act, fail, refresh, verifyTask, redoTask]);

  /**
   * 接管详情抽屉：原型自带的 openRunDetail 渲染的是写死的 RUN_DETAIL_FULL
   * （public.orders / 4,820 行/秒 / 184,256 MB）。这里覆盖成按 taskId 拉真实详情。
   *
   * 覆盖而不是改原型脚本：原型是 1:1 抽取的资产，改动会在下次 extract 时丢失；
   * 挂在 window 上是唯一的稳定接缝，且原型所有按钮都是 onclick="openRunDetail(...)"。
   */
  useEffect(() => {
    if (!ready) return;
    const win = window as unknown as {
      openRunDetail?: (id: string, mode: string) => void;
      CURRENT_TASK_ID?: string;
    };
    const previous = win.openRunDetail;
    win.openRunDetail = (taskId: string, mode: string) => {
      // 先让原型打开抽屉并设置标题（保持既有交互），再用真实数据覆盖正文
      previous?.(taskId, mode);
      const node = host.current;
      const body = node?.ownerDocument.getElementById("ld-body");
      const sub = node?.ownerDocument.getElementById("ld-sub");
      if (sub) sub.textContent = taskId;
      if (!body) return;
      body.innerHTML =
        `<div class="det"><div class="det-b" style="color:var(--ink-3);font-size:12px;padding:14px">` +
        `正在读取 ${taskId} 的运行详情…</div></div>`;
      void (async () => {
        try {
          const task = await request<SyncTask>(
            `/sync/tasks/${encodeURIComponent(taskId)}`,
            "GET",
          );
          renderRunDetail(body, task, mode);
          renderTaskActions(body, task, {
            act,
            verify: verifyTask,
            redo: redoTask,
          });
        } catch (failure) {
          body.innerHTML =
            `<div class="det"><div class="det-b" style="padding:14px">` +
            `<div style="border:1px solid var(--danger);border-radius:8px;padding:11px;` +
            `font-size:12px;color:var(--danger);line-height:1.6">` +
            `运行详情读取失败：${escapeText(
              failure instanceof Error ? failure.message : String(failure),
            )}。未显示任何演示数据。</div></div></div>`;
        }
      })();
      win.CURRENT_TASK_ID = taskId;
    };
    return () => {
      win.openRunDetail = previous;
    };
  }, [ready, act, verifyTask, redoTask]);

  /**
   * 接管迁移报告：原型 `REPORT` 是写死的 public.orders 那批数据。
   *
   * `openReport(id)` 只把 id 塞进 REPORT 再调 renderReport()，所以覆盖 openReport
   * 并在打开前把 REPORT 换成真实任务的折形，其余汇总/结论条/卡片全部沿用原型算法。
   * 报告入口按钮使用真实 taskId，由 renderTaskRows 里渲染的行菜单驱动。
   */
  useEffect(() => {
    if (!ready) return;
    const win = window as unknown as {
      openReport?: (id?: string) => void;
      renderReport?: () => void;
      REPORT?: unknown;
    };
    const previous = win.openReport;
    win.openReport = (taskId?: string) => {
      const node = host.current;
      const doc = node?.ownerDocument;
      if (!taskId) {
        previous?.();
        return;
      }
      const task = (tasks ?? []).find((item) => item.taskId === taskId);
      if (!task) {
        // 列表里没有这个任务：如实报错，不回落到演示 REPORT
        const body = doc?.getElementById("rp-body");
        if (body)
          body.innerHTML =
            `<div style="padding:14px;color:var(--danger);font-size:12px">` +
            `找不到任务 ${escapeText(taskId)}，无法生成报告。</div>`;
        doc?.getElementById("rdrawer")?.classList.add("on");
        return;
      }
      const mode = planModes.get(task.taskId) ?? "";
      win.REPORT = toProtoReport(
        task,
        mode,
        taskSourceName(task, sources),
        taskTargetName(task, sources),
        "源库",
        "目标库",
      );
      previous?.(taskId);
      win.renderReport?.();
    };
    return () => {
      win.openReport = previous;
    };
  }, [tasks, planModes, sources, ready]);

  // 总览点任务跳过来时定位到任务运行视图并高亮该行。
  // 行是异步渲染的（先拿列表再写 DOM），所以这里依赖 tasks：列表落地后重新尝试定位，
  // 否则会出现"跳过来了但没高亮"——任务行还没生成就跑了一次选择器。
  useEffect(() => {
    const taskId = state?.focusSyncTask;
    if (!taskId) return;
    const node = host.current;
    if (!node) return;

    const apply = () => {
      const win = window as unknown as { showView?: (view: string) => void };
      win.showView?.("run");
      node.querySelectorAll(".trow.is-focus").forEach((row) => {
        row.classList.remove("is-focus");
        row.removeAttribute("data-task-id");
      });
      const rows = Array.from(
        node.querySelectorAll<HTMLElement>("#view-run .trow[data-task-id]"),
      );
      if (rows.length === 0) return;
      // 精确匹配 data-task-id：按文本截断匹配会命中错误行
      const target =
        rows.find((row) => row.dataset.taskId === taskId) ?? rows[0];
      target.classList.add("is-focus");
      target.setAttribute("data-task-id", taskId);
      target.scrollIntoView?.({ block: "center" });
    };

    const frame = requestAnimationFrame(apply);
    return () => cancelAnimationFrame(frame);
  }, [state?.focusSyncTask, tasks]);

  return (
    <div className="sy-proto-host">
      {actionError && (
        <ActionErrorDialog
          message={actionError}
          onClose={() => setActionError("")}
        />
      )}
      <div className="sy-proto" ref={host} />
    </div>
  );
}

/**
 * 写操作失败的弹窗。
 *
 * 旧实现是在原型容器上方插一条整宽横幅。它占着顶部空间、把下面的向导整体推下去，
 * 而这个位置在标签栏与视图按钮之间，看起来像是页面级告警而不是一次操作的结果。
 * 失败本来就是"这一刻的这一次点击"的反馈，所以改成浮层：不参与文档流，不挤占
 * 顶部空间；遮罩拦住后续误点，关掉即回到原来的位置和滚动高度。
 *
 * 样式全部内联：原型的 .modal 系列按 .sy-proto 作用域化，而这个浮层挂在 .sy-proto
 * 之外，用那些类名拿不到规则。
 *
 * 导出是为了可单测：原型的内联 onclick 在 jsdom 里跑不起来（脚本在 Node realm
 * 求值，顶层函数不成为全局），没法从交互路径触发它。
 */
export function ActionErrorDialog(props: { message: string; onClose: () => void }) {
  const { message, onClose } = props;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      role="presentation"
      onClick={(event) => {
        // 只认点在自己身上的点击；点到卡片内部不该关闭
        if (event.target === event.currentTarget) onClose();
      }}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 90,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
        background: "rgba(24,32,48,.34)",
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="sy-action-error-title"
        style={{
          width: "min(520px,100%)",
          background: "#fff",
          borderRadius: 10,
          boxShadow: "0 16px 48px rgba(20,30,50,.22)",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "flex-start",
            justifyContent: "space-between",
            gap: 12,
            padding: "13px 15px",
            borderBottom: "1px solid #e6e9f0",
          }}
        >
          <h3
            id="sy-action-error-title"
            style={{
              margin: 0,
              fontSize: 13.5,
              fontWeight: 600,
              color: "var(--danger,#d94040)",
            }}
          >
            操作未完成
          </h3>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            style={{
              border: 0,
              background: "none",
              cursor: "pointer",
              fontSize: 19,
              lineHeight: 1,
              padding: "0 2px",
              color: "#9aa3b2",
            }}
          >
            ×
          </button>
        </div>
        <div
          style={{
            padding: "14px 15px",
            fontSize: 12.5,
            lineHeight: 1.7,
            color: "#33405a",
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
          }}
        >
          {message}
        </div>
        <div
          style={{
            display: "flex",
            justifyContent: "flex-end",
            padding: "11px 15px",
            borderTop: "1px solid #e6e9f0",
            background: "#fafbfd",
          }}
        >
          <button
            type="button"
            onClick={onClose}
            style={{
              cursor: "pointer",
              padding: "6px 14px",
              fontSize: 12,
              borderRadius: 6,
              border: "1px solid var(--danger,#d94040)",
              background: "var(--danger,#d94040)",
              color: "#fff",
            }}
          >
            知道了
          </button>
        </div>
      </div>
    </div>
  );
}

/** 转义后插进 innerHTML，避免任务名里的特殊字符破坏结构。 */
function escapeText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * 任务对应的源/目标数据源名。
 *
 * 任务详情不带端点名称（只有 planId），这里按原型的端点短码映射回数据源列表
 * 里的真实实例名。拿不到就返回占位符，不编造库名。
 */
function taskSourceName(task: SyncTask, sources?: Datasource[]): string {
  const win = window as unknown as { SRC?: string };
  const match = sourceFor(sources, win.SRC);
  return match ? `${match.name}(${match.databaseName})` : task.planId.slice(0, 8);
}

function taskTargetName(task: SyncTask, sources?: Datasource[]): string {
  const win = window as unknown as { TGT?: string };
  const match = sourceFor(sources, win.TGT);
  return match ? `${match.name}(${match.databaseName})` : "—";
}

/** 数据库类型到原型短码。 */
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

/** 原型端点短码对应的真实数据源。同类型多实例时取第一个。 */
function sourceFor(
  sources: Datasource[] | undefined,
  code: string | undefined,
): Datasource | undefined {
  if (!sources?.length || !code) return undefined;
  return sources.find((ds) => shortCode(ds.type) === code);
}