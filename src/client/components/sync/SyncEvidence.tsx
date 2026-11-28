import { Overlay } from "./Overlay.tsx";
import React, { useEffect, useRef, useState } from "react";
import { request } from "../../api.ts";
import { formatDateTime } from "../../display.ts";
import { useStreamEvent, useStreamState } from "../../eventStream.ts";
import { DonutChart } from "../charts.tsx";
import { conditionLabel } from "../../syncClient.ts";
import { CdcExecutionPanel } from "./CdcExecutionPanel.tsx";
import { SqlCodeBlock } from "../SqlCodeBlock.tsx";
import type { MigrationTaskConfig } from "../../syncClient.ts";
export type EvidenceRow = Record<string, any>;
export interface PageResult {
  items: EvidenceRow[];
  total: number;
  page: number;
  pageSize: number;
  summary?: EvidenceRow;
}
export const qs = (
  page: number,
  pageSize: number,
  keyword = "",
  status = "",
  kind = "",
) =>
  new URLSearchParams({
    page: String(page),
    pageSize: String(pageSize),
    keyword,
    status,
    kind,
  }).toString();
/**
 * 运行时长格式化：`mm:ss`，超过一小时补成 `h:mm:ss`。
 *
 * <p>只显示到秒：迁移任务是分钟级动作，毫秒位每帧跳动反而干扰读数。
 * 用 tabular-nums（见样式）保证数字等宽，秒表跳动时整行不抖。
 */
export const formatElapsed = (ms?: number | null) => {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "—";
  const total = Math.floor(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`;
};

export const show = (value: unknown) =>
  value == null
    ? "—"
    : typeof value === "object"
      ? JSON.stringify(value)
      : String(value);
/** 错误对象的人类可读描述；只有 code 时也明确显示，避免落回 “—”。 */
export const errorText = (error?: EvidenceRow | null) => {
  if (!error) return null;
  const message = typeof error.message === "string" ? error.message : "";
  return message
    ? `${error.code ?? "OBJECT_FAILED"}: ${message}`
    : String(error.code ?? "OBJECT_FAILED");
};
export function Pager({
  data,
  page,
  size,
  onPage,
  onSize,
  compact = false,
}: {
  data?: PageResult;
  page: number;
  size: number;
  onPage: (n: number) => void;
  onSize: (n: number) => void;
  /**
   * 窄容器（190px 侧栏）用紧凑形态：只保留「第 x/y 页」与翻页按钮，
   * 每页条数交给默认值。用属性而不是 CSS 覆盖，是因为共享分页器在
   * workspace.css 里带 !important 的横向布局规则，靠选择器压不住。
   */
  compact?: boolean;
}) {
  if (compact) {
    const pages = Math.max(1, Math.ceil((data?.total ?? 0) / size));
    return (
      <div className="pager v3-pager compact">
        <button
          className="btn sm"
          disabled={!page}
          onClick={() => onPage(page - 1)}
          aria-label="上一页"
        >
          ‹
        </button>
        <span className="v3-pager-mini">
          {page + 1}/{pages}
        </span>
        <button
          className="btn sm"
          disabled={(page + 1) * size >= (data?.total ?? 0)}
          onClick={() => onPage(page + 1)}
          aria-label="下一页"
        >
          ›
        </button>
      </div>
    );
  }
  return (
    <div className="pager v3-pager" style={{ display: "flex", flexWrap: "nowrap", whiteSpace: "nowrap", overflowX: "auto", alignItems: "center", justifyContent: "flex-end", gap: 12 }}>
      <span>
        共 {data?.total ?? 0} 条 · 第 {page + 1} /{" "}
        {Math.max(1, Math.ceil((data?.total ?? 0) / size))} 页
      </span>
      <label className="pagesize-inline" style={{ display: "inline-flex", flexDirection: "row", flex: "none", alignItems: "center", whiteSpace: "nowrap", gap: 5 }}>
        每页{" "}
        <select
          aria-label="每页条数"
          style={{ width: 68, minWidth: 68 }}
          value={size}
          onChange={(e) => {
            onSize(+e.target.value);
            onPage(0);
          }}
        >
          {[10, 20, 50].map((n) => (
            <option key={n}>{n}</option>
          ))}
        </select>{" "}
        条
      </label>
      <button
        className="btn sm"
        disabled={!page}
        onClick={() => onPage(page - 1)}
      >
        上一页
      </button>
      <button
        className="btn sm"
        disabled={(page + 1) * size >= (data?.total ?? 0)}
        onClick={() => onPage(page + 1)}
      >
        下一页
      </button>
    </div>
  );
}
/**
 * 处理进度：确定百分比条。
 *
 * 原实现用原生 `<progress>` 且 `value={undefined}`：浏览器对无值进度条会渲染
 * **indeterminate 走马灯**，看起来像一直在动，实际没有任何进度含义。
 * 未执行 / 未采集时必须是一条空槽（灰底、无填充、无动画），
 * 有值时才按 1–100 填充——两者都是静态状态，不要用动画表达"在动"。
 *
 * 空状态类名用 `is-idle` 而不是 `empty`：`empty` 是全局空态占位块的类名
 * （sync.css 的 `.empty{display:flex;border:1px dashed;padding:14px}`），
 * 复用会把进度条撑成 98px 高的虚线盒子。
 */
/**
 * 进度条。
 *
 * <p>`tone` 让进度颜色跟随任务状态：失败红、停止/已取消橙、其余蓝。
 * 没有它时，一条「已取消 · 11%」的任务会显示橙色状态配蓝色进度条，
 * 两个颜色各说各话，用户得先分辨哪个才是结论。
 */
export function Progress({
  value,
  tone = "brand",
}: {
  value?: number | null;
  tone?: "brand" | "ok" | "warn" | "danger";
}) {
  const known = typeof value === "number" && Number.isFinite(value);
  const percent = known ? Math.max(0, Math.min(100, value as number)) : 0;
  return (
    <span
      className={`v3-progress${known ? "" : " is-idle"} tone-${tone}`}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      {...(known ? { "aria-valuenow": Math.round(percent) } : {})}
      aria-label={known ? `处理进度 ${Math.round(percent)}%` : "尚未开始"}
    >
      <span className="v3-progress-track" aria-hidden="true">
        {known && (
          <span className="v3-progress-fill" style={{ width: `${percent}%` }} />
        )}
      </span>
      <span className="v3-progress-num">{known ? `${Math.round(percent)}%` : "—"}</span>
    </span>
  );
}
export function Inventory({
  config,
  onSummary,
}: {
  config: MigrationTaskConfig;
  onSummary?: (s: EvidenceRow) => void;
}) {
  const [page, setPage] = useState(0),
    [size, setSize] = useState(10),
    [keyword, setKeyword] = useState(""),
    [kind, setKind] = useState(""),
    [data, setData] = useState<PageResult>(),
    [loading, setLoading] = useState(true),
    [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    setError("");
    // 对象清单要逐表读元数据，大范围能跑好几秒。这一格如果只是空白，
    // 用户会以为「没有对象」或「界面卡死了」，所以整段请求期间都保留 loading。
    setLoading(true);
    void request<PageResult>(
      `/sync/inventory?${qs(page, size, keyword, "", kind)}`,
      "POST",
      config,
    )
      .then((r) => {
        if (alive) {
          setData(r);
          setPage(r.page);
          onSummary?.(r.summary ?? {});
        }
      })
      .catch((e) => alive && setError(e.message))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [config, page, size, keyword, kind]);
  return (
    <>
      <div className="v3-toolbar">
        <input
          aria-label="对象检索"
          placeholder="检索源表 / 目标表"
          value={keyword}
          onChange={(e) => {
            setKeyword(e.target.value);
            setPage(0);
          }}
        />
        <select
          aria-label="表类型"
          value={kind}
          onChange={(e) => {
            setKind(e.target.value);
            setPage(0);
          }}
        >
          <option value="">全部类型</option>
          <option value="TABLE">普通表</option>
          <option value="PARTITION_ROOT">分区表</option>
        </select>
      </div>
      {error && (
        <div role="alert" className="notice danger">
          {error}
        </div>
      )}
      <div className="tblwrap">
        <table className="tbl v3-table">
          <thead>
            <tr>
              {[
                "源表",
                "目标表",
                "表类型",
                "映射来源",
                ...(config.mode === "CONDITION_INCREMENTAL"
                  ? ["增量条件"]
                  : []),
                config.mode === "CONDITION_INCREMENTAL"
                  ? "条件匹配行数"
                  : "预计行数",
                "预计大小（字节）",
                "预计分片",
                "质量",
                "错误",
              ].map((x) => (
                <th key={x}>{x}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data?.items?.map((r) => (
              <tr key={r.sourceTable}>
                {[
                  "sourceTable",
                  "targetTable",
                  "kind",
                  "mappingOrigin",
                  ...(config.mode === "CONDITION_INCREMENTAL"
                    ? ["condition"]
                    : []),
                  "estimatedRows",
                  "estimatedBytes",
                  "plannedSplits",
                  "quality",
                  "error",
                ].map((k) => (
                  <td key={k} title={show(r[k])}>
                    {k === "mappingOrigin" ? (
                      r[k] === "MANUAL" ? (
                        <span className="om-priority">人工优先</span>
                      ) : (
                        "范围默认"
                      )
                    ) : k === "condition" ? (
                      conditionLabel(r[k])
                    ) : (
                      show(r[k])
                    )}
                  </td>
                ))}
              </tr>
            ))}
            {loading && (
              <tr>
                <td colSpan={9}>
                  {/* 逐表读元数据期间给出明确等待态：这一格空着会被读成「没有对象」。 */}
                  <span className="sy-inline-loading" role="status" aria-live="polite">
                    <svg
                      className="sy-spin"
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      aria-hidden="true"
                    >
                      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2.4" opacity=".25" />
                      <path
                        d="M21 12a9 9 0 0 0-9-9"
                        stroke="currentColor"
                        strokeWidth="2.4"
                        strokeLinecap="round"
                      />
                    </svg>
                    正在加载对象清单…
                  </span>
                </td>
              </tr>
            )}
            {!loading && !data?.items?.length && (
              <tr>
                <td colSpan={9}>没有匹配对象</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <Pager
        data={data}
        page={page}
        size={size}
        onPage={setPage}
        onSize={setSize}
      />
    </>
  );
}
const terminal = new Set([
  "SUCCEEDED",
  "FAILED",
  "SKIPPED",
  "CANCELLED",
  "NOT_RUN",
]);

/**
 * 仍显示「运行中」时的兜底轮询间隔。
 *
 * <p>2 秒：比 SSE 慢得多，只在事件断流（任务已结束但前端没收到通知）时
 * 起作用；正常运行期间这点请求量可以忽略，却能在任务结束后很快收敛到
 * 真实状态，而不是让用户看到「失败 · 运行 3 小时」。
 */
const TERMINAL_POLL_MS = 2000;

/** 对象详情的五个页签；顺序即分段控件滑块的滑动序。 */
const DETAIL_TABS = ["概览", "字段映射", "分片", "DDL", "错误与校验"];

/** 校验结果徽标配色：PASS 绿、WARN 黄、FAIL 红，其余灰色兜底。 */
const validationChipOf = (status: unknown) =>
  status === "PASS"
    ? "ok"
    : status === "WARN"
      ? "warn"
      : status === "FAIL"
        ? "danger"
        : "ghost";

/**
 * FAIL 校验项的人类可读原因：按指标语义从预期/实际推导，
 * 只陈述数据里能证实的事实，不虚构后端没有的失败描述。
 */
export const validationReasonOf = (v: EvidenceRow) => {
  if (v.status !== "FAIL") return "";
  const metric = String(v.metric ?? "").toUpperCase();
  if (metric.includes("ROW") || metric.includes("COUNT"))
    return "行数不一致：源与目标的统计行数不匹配";
  if (
    metric.includes("HASH") ||
    metric.includes("SHA") ||
    metric.includes("DIGEST")
  )
    return "内容哈希不一致：源与目标的数据内容存在差异";
  return "预期值与实际值不匹配";
};

/**
 * 「执行详情」对象表的列布局：唯一来源。
 *
 * <p>这张表原先用三个位置强耦合的数组描述同一件事：`colgroup` 的宽度数组、表头文案
 * 数组、表体里逐列渲染的 JSX。三者只要有一处不同步，列宽就会错位到别的列上 ——
 * 而这张表有 12 列、表头文案还随 cdc 模式切换，很难靠肉眼发现。
 *
 * <p>现在把「列身份 + 宽度 + 文案」放在一处，{@link objectColumnsOf} 按模式算出实际
 * 列序，表头和 colgroup 都由它派生。表体仍按 key 渲染，但列的先后由这里决定。
 *
 * <p>顺序取舍：进度与错误排在状态 / 阶段之前。打开这一屏最先要回答的是「跑到哪了」
 * 和「为什么停了」，状态是结论、计数量是佐证，排在后面即可；此前进度与错误贴在末尾，
 * 必须横向滚动才能看到。
 */
type ObjectColumnId =
  | "sourceName"
  | "targetName"
  | "tableKind"
  | "targetAction"
  | "progress"
  | "error"
  | "status"
  | "metric1"
  | "metric2"
  | "metric3"
  | "metric4"
  | "actions";

interface ObjectColumn {
  id: ObjectColumnId;
  label: string;
  width: number;
}

/** FULL 模式的四个计数量列（源行数 / 读取 / 提交确认 / 源大小）。 */
const FULL_METRIC_COLUMNS: ObjectColumn[] = [
  { id: "metric1", label: "源行数", width: 120 },
  { id: "metric2", label: "读取", width: 120 },
  { id: "metric3", label: "提交确认", width: 140 },
  { id: "metric4", label: "源大小（字节）", width: 140 },
];

/** CDC 模式的四个计数量列。进度列在 CDC 下表示快照完成度。 */
const CDC_METRIC_COLUMNS: ObjectColumn[] = [
  { id: "metric1", label: "读取事件", width: 120 },
  { id: "metric2", label: "提交确认事件", width: 140 },
  { id: "metric3", label: "快照读取", width: 120 },
  { id: "metric4", label: "提交延迟", width: 140 },
];

/**
 * 按当前模式给出完整列序（含宽度），表头与 colgroup 的唯一来源。
 *
 * <p>顺序按「看这一屏时的问题强度」排：
 * <ol>
 *   <li>对象是谁（源/目标/类型）——定位用；</li>
 *   <li>进度、计数量、错误、状态——「跑到哪了 / 为什么停」；</li>
 *   <li>策略——只读的处置方式，几乎不用逐行看，挪到最后；</li>
 *   <li>操作——固定在末尾。</li>
 * </ol>
 *
 * <p>计数量列（源行数 / 读取 / 提交确认）紧跟在进度之后、错误之前：它们是
 * 进度的佐证，和「为什么停」挨着看才有意义。策略原先在类型之后，占掉一屏
 * 最贵的横向位置却只是重复同样的 CREATE_NEW。
 *
 * <p>CDC 把「读取事件」提到计数量首位——实时同步最先要看的是读到没有，
 * 快照读取只在初始阶段有意义。
 */
export function objectColumnsOf(cdc: boolean): ObjectColumn[] {
  return [
    { id: "sourceName", label: "源对象", width: 240 },
    { id: "targetName", label: "目标对象", width: 240 },
    { id: "tableKind", label: "类型", width: 130 },
    { id: "progress", label: cdc ? "快照进度" : "进度", width: 160 },
    ...(cdc ? CDC_METRIC_COLUMNS : FULL_METRIC_COLUMNS),
    { id: "error", label: "错误", width: 240 },
    { id: "status", label: "状态 / 阶段", width: 200 },
    { id: "targetAction", label: "策略", width: 180 },
    { id: "actions", label: "操作", width: 120 },
  ];
}

/**
 * 计数量列在各模式下读取的字段：数组顺序与 metric1..4 一一对应，
 * 必须与 {@link FULL_METRIC_COLUMNS} / {@link CDC_METRIC_COLUMNS} 的 label 顺序一致。
 *
 * <p>CDC 侧把读事件提到首位：实时同步第一个问题是「读到没有」，快照读取只在
 * 初始阶段有意义，排在事件之后。
 */
const METRIC_KEYS = {
  full: ["sourceRows", "readRows", "commitAckRows", "estimatedBytes"],
  cdc: ["readEvents", "commitAckEvents", "snapshotRows", "lagMs"],
} as const;
export function ExecutionDrawer({
  taskId,
  executionId,
  report = false,
  mode,
  /**
   * 提交失败的原因（父组件 execute 请求被拒时传入）。
   *
   * <p>为什么必须由父组件传进来：抽屉在点击瞬间就以 executionId="" 打开，
   * 而执行被后端拒绝时不会产生 executionId。抽屉若无此入参就永远停在
   * 「准备中」，把一个确定失败的结果显示成「还在准备」。
   */
  submitError,
  onRetry,
  onClose,
}: {
  taskId: string;
  executionId: string;
  report?: boolean;
  mode?: string;
  submitError?: string;
  onRetry?: () => void;
  onClose: () => void;
}) {
  const base = `/sync/tasks/${encodeURIComponent(taskId)}/executions/${encodeURIComponent(executionId)}`;
  const [page, setPage] = useState(0),
    [size, setSize] = useState(10),
    [keyword, setKeyword] = useState(""),
    [status, setStatus] = useState(""),
    [kind, setKind] = useState(""),
    [data, setData] = useState<PageResult>(),
    [stats, setStats] = useState<EvidenceRow>({}),
    [reportData, setReportData] = useState<EvidenceRow>(),
    [object, setObject] = useState<string>(),
    [error, setError] = useState(""),
    /*
     * 对象表是否还在等首批数据。
     *
     * <p>和执行页对象清单不同，这里不能只看「items 为空」：执行失败时后端
     * 可能一条对象证据都没有（计划编译失败根本没开始搬数据），那种空是
     * 结论，不是等待。必须显式区分「还没拿到响应」与「拿到了但是空」，
     * 否则加载期间会闪一句「没有匹配对象」。
     */
    [objectsLoading, setObjectsLoading] = useState(true),
    [tick, bump] = useState(0),
    [cdcTick, bumpCdc] = useState(0),
    /*
     * 秒表：以「执行起点 → 服务器当前时刻」为基准，在本地每 500ms 递增。
     *
     * <p>为什么不用每帧请求服务端算好的 elapsedMs：进度事件是秒级甚至更稀的，
     * 只靠它刷新时秒表会一顿一顿地跳。这里把服务端给的 elapsedMs 与收到该值时的
     * 本地时刻一起记下，之后按本地时钟差累加——服务器时间负责定基准（不受浏览器
     * 时钟偏差影响），本地时钟负责平滑走秒。收到新事件时重新对齐，避免长时间漂移。
     */
    [clock, setClock] = useState<{ base: number; at: number; running: boolean }>(
      { base: 0, at: Date.now(), running: false },
    ),
    /** 本地时钟：仅用于让秒表在两次进度事件之间平滑走字。 */
    [now, setNow] = useState(() => Date.now());
  const live = useStreamState();
  /** 上一次生效的查询指纹：只在其变化时进入 loading，避免后台刷新闪转圈。 */
  const queryKeyRef = useRef<string>("");
  useStreamEvent("sync.task", (e) => {
    const r = e as EvidenceRow;
    if (
      r.taskId === taskId &&
      (!r.executionId || r.executionId === executionId)
    ) {
      if (r.eventType === "CDC_PROGRESS" && r.cdc) {
        setStats((previous) => ({
          ...previous,
          cdc:
            Number(r.cdc.sequence) >= Number(previous.cdc?.sequence ?? 0)
              ? r.cdc
              : previous.cdc,
        }));
        bumpCdc((n) => n + 1);
        return;
      }
      if (r.progress) setStats(r.progress);
      bump((n) => n + 1);
    }
  });
  /*
   * 秒表基准对齐：拿到新的 elapsedMs 就重设基准。
   *
   * <p>running=false 表示执行已终结，此时基准不再累加，读数冻结在最终耗时上。
   */
  useEffect(() => {
    if (typeof stats.elapsedMs !== "number") return;
    setClock({
      base: stats.elapsedMs,
      at: Date.now(),
      running: stats.running !== false && !stats.finishedAt,
    });
  }, [stats.elapsedMs, stats.running, stats.finishedAt]);
  /*
   * 终结兜底轮询：状态还显示「运行中」时，定期重新拉一次 progress。
   *
   * <p>原来的刷新完全靠 SSE 事件驱动。任务一旦结束就不再推送，于是：
   * 后端已经写了 status=FAILED、finished_at，前端却收不到那条消息，
   * stats 停在最后一条「运行中」的快照上——界面一直显示迁移中，
   * 秒表也一直往上走，用户只能刷新页面才看得到真相。
   *
   * <p>这里不判断「多久没事件」，只看 stats 自己是否还认为在跑：
   * 只要它还认为在跑，就说明前端尚未收到终结通知，此时轮询是唯一可靠的
   * 收敛手段。拿到 running=false 后本 effect 自然停止，不会长期空转。
   */
  useEffect(() => {
    if (!executionId) return;
    if (typeof stats.running !== "boolean" || stats.running === false) return;
    const timer = window.setInterval(() => bump((n) => n + 1), TERMINAL_POLL_MS);
    return () => window.clearInterval(timer);
  }, [executionId, stats.running, stats.finishedAt]);
  /* 运行中每 500ms 推进本地时刻；终结后不再创建定时器，避免空转。 */
  useEffect(() => {
    if (!clock.running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [clock.running]);
  const elapsedMs = clock.running ? clock.base + (now - clock.at) : clock.base;
  useEffect(() => {
    /*
     * 还没有 executionId 表示任务已提交、正在等后端返回。
     *
     * <p>此时不能拿空 id 去拼 URL 请求（会得到 404，抽屉里刷出一屏红色），
     * 也不能什么都不显示——那正是「点了没反应」。改为停在这个分支，
     * 由渲染层显示准备中并轮询父组件传来的 executionId。
     */
    if (!executionId) return;
    let alive = true;
    /*
     * 何时显示 loading：查询条件变了才遮挡表格。
     *
     * <p>这个 effect 同时承担两种刷新：用户改筛选/翻页，以及 SSE 事件与兜底
     * 轮询带来的后台刷新。后台刷新如果也置 loading，已经显示出来的对象表
     * 会每 2 秒闪一次转圈。所以只在「查询指纹」变化时才进入等待态，其余
     * 情况就地更新数据。
     */
    const queryKey = [executionId, page, size, keyword, status, kind].join("|");
    if (queryKeyRef.current !== queryKey) {
      queryKeyRef.current = queryKey;
      setObjectsLoading(true);
    }
    void Promise.all([
      request<PageResult>(
        `${base}/objects?${qs(page, size, keyword, status, kind)}`,
      ),
      request<EvidenceRow>(`${base}/progress`),
      ...(report ? [request<EvidenceRow>(`${base}/report`)] : []),
    ])
      .then(([d, s, r]) => {
        if (alive) {
          setData(d);
          setStats((previous) => ({
            ...s,
            ...(Number(previous.cdc?.sequence) > Number(s.cdc?.sequence ?? 0)
              ? { cdc: previous.cdc }
              : {}),
          }));
          if (r) setReportData(r);
          setPage(d.page);
          setError("");
        }
      })
      .catch((e) => alive && setError(e.message))
      .finally(() => alive && setObjectsLoading(false));
    return () => {
      alive = false;
    };
  }, [base, page, size, keyword, status, kind, tick, Math.trunc(cdcTick / 5), live, report, executionId]);
  const cdc = mode === "CDC" || stats.cdc?.mode === "CDC";
  /** 表头、colgroup、表体单元格共用的列序；改顺序只改 objectColumnsOf。 */
  const objectColumns = objectColumnsOf(cdc);
  /*
   * 对象表是否该显示等待态。
   *
   * <p>没有 executionId 时抽屉整体停在「正在提交」，一个请求都还没发出去；
   * 此时对象表再显示一个「正在加载对象」，就会让界面同时挂着两条等待提示，
   * 读起来像两件事都在进行。只在真正发过请求之后才算加载。
   */
  const awaitingObjects = Boolean(executionId) && objectsLoading;
  /*
   * 执行失败横幅：只在「已终结 + 未成功」时出现。
   *
   * <p>为什么必须有这一块：计划编译失败（PLAN_INVALID）、提交被拒这类执行
   * 在任何对象开始搬运之前就终止，`sync_object_run` 一条记录都没有。原先
   * 抽屉只渲染对象证据，于是整屏唯一的内容就是「没有匹配对象」，顶部指标
   * 全是「—」、秒表冻结——用户完全看不出这次执行失败了，更看不到为什么失败。
   *
   * <p>原因三元回退：快照的 resultMessage → resultCode → 通用说明，保证这一格
   * 永远有可读内容，不会退回成一排破折号。
   */
  const executionStatus = String(
    stats.executionStatus ?? stats.status ?? "",
  ).toUpperCase();
  const failed = ["FAILED", "UNKNOWN_OUTCOME"].includes(executionStatus);
  const failureReason =
    String(stats.resultMessage ?? "").trim() ||
    String(stats.resultCode ?? "").trim() ||
    (executionStatus === "UNKNOWN_OUTCOME"
      ? "执行结果未能确认，请核对目标回执"
      : "执行失败，未记录具体原因，请查看执行日志");
  /*
   * CDC 有自己的失败通道（遥测里的 latestError），已经由 CdcExecutionPanel 展示。
   * 那里已有内容时不再重复一条横幅；只有遥测缺失、快照仍报失败时才补位，
   * 避免同一条失败原因在抽屉里出现两次。
   */
  const cdcAlreadyExplainsFailure = Boolean(
    stats.cdc?.latestError ||
      ["FAILED", "STOPPED"].includes(String(stats.cdc?.health ?? "")),
  );
  const showFailureBanner = failed && !(cdc && cdcAlreadyExplainsFailure);
  return (
    <Overlay onClose={onClose}>
      <div className="v3-mask">
        <aside
          className="v3-drawer"
          role="dialog"
          aria-modal="true"
          aria-label={
            cdc
              ? report
                ? "CDC 运行报告"
                : "CDC 实时详情"
              : report
                ? "迁移报告"
                : "执行详情"
          }
        >
          <header>
            <h3>
              {cdc
                ? report
                  ? "CDC 运行报告"
                  : "CDC 实时详情"
                : report
                  ? "迁移报告"
                  : "执行详情"}
            </h3>
            <button className="btn" onClick={onClose}>
              关闭
            </button>
          </header>
          <div className="v3-body">
            {/*
              提交阶段只有两种结果：等待中，或已经被拒绝。
              被拒绝时必须显示原因并给出重试入口——原先无论结果都显示「准备中」，
              一个确定失败的任务会永远停在转圈上，用户只能反复点执行。
            */}
            {!executionId &&
              (submitError || error ? (
                <div className="notice danger" role="alert">
                  <b>执行未启动</b>
                  <div style={{ whiteSpace: "pre-wrap" }}>{submitError || error}</div>
                  <div className="v3-toolbar" style={{ margin: "8px 0 0" }}>
                    {onRetry && (
                      <button className="btn primary" onClick={onRetry}>
                        重新执行
                      </button>
                    )}
                    <button className="btn" onClick={onClose}>
                      关闭
                    </button>
                  </div>
                </div>
              ) : (
                <div className="notice sy-preparing" role="status" aria-live="polite">
                  <b>
                    <svg
                      className="sy-spin"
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
                    </svg>{" "}
                    正在提交
                  </b>
                  <div>
                    正在展开迁移范围、读取两端结构并编译映射计划。计划编译在执行器后台进行，
                    提交成功后这里会自动刷新进度与运行时间。
                  </div>
                </div>
              ))}
            {showFailureBanner && (
              <div className="notice danger" role="alert">
                <b>
                  执行失败
                  {stats.resultCode ? ` · ${stats.resultCode}` : ""}
                </b>
                {/* 原因可能很长（多张表的阻断项拼在一起），保留换行让它可读。 */}
                <div style={{ whiteSpace: "pre-wrap" }}>{failureReason}</div>
                {/*
                  零对象不是「筛选没匹配上」，而是这次执行根本没走到对象阶段。
                  不点明这一点，用户会去检索框里反复改关键词。
                */}
                {!awaitingObjects && !data?.items?.length && (
                  <div className="hint">
                    本次执行未产生对象级记录，说明失败发生在建表或搬运之前，请按上方原因修正配置后重新执行。
                  </div>
                )}
              </div>
            )}
            {cdc && (
              <CdcExecutionPanel
                cdc={stats.cdc}
                base={base}
                tick={cdcTick + tick}
                connected={live}
                report={report}
              />
            )}
            {!cdc && (
              <>
                <div className="v3-toolbar">
                  <b>总体处理进度</b>
                  <Progress value={stats.progressPercent} />
                  {/*
                    运行时间紧跟进度条：这两个数字要一起读——「5% 已经跑了 12 分钟」
                    和「5% 才 30 秒」是完全不同的结论。计时基准是点击执行的时刻
                    （后端 elapsedMs），不是首条对象证据，因此准备阶段也算在内。
                  */}
                  <span className="v3-elapsed" title="从点击执行开始计时">
                    <svg
                      width="12"
                      height="12"
                      viewBox="0 0 16 16"
                      fill="none"
                      aria-hidden="true"
                    >
                      <circle
                        cx="8"
                        cy="8"
                        r="6.2"
                        stroke="currentColor"
                        strokeWidth="1.4"
                      />
                      <path
                        d="M8 4.6V8l2.4 1.6"
                        stroke="currentColor"
                        strokeWidth="1.4"
                        strokeLinecap="round"
                      />
                    </svg>
                    {formatElapsed(elapsedMs)}
                  </span>
                  <span className="hint">
                    {/*
                      阶段前缀：PREPARING 期间对象行全为 PENDING、进度恒为 0%，
                      不标出来会被读成「卡住了」。等 phase 转 RUNNING 才显示「运行中」。
                    */}
                    {stats.phase === "PREPARING" ? "准备中 · " : ""}
                    {live ? "实时连接" : "连接中"} · {stats.completed ?? 0} /{" "}
                    {stats.total ?? 0} 对象
                  </span>
                </div>
                {/*
                  七项指标收敛到一行。

                  <p>原先 3 列网格把 7 项排成 3+3+1，最后一行只剩「线程数」一项，
                  占掉一整行高度却几乎没信息量，把对象表格往下压。改成一条
                  横向指标带：每项「标签在上、数值在下」，项间用分隔线区隔，
                  容器不换行，窄屏时整条横向滚动。
                */}
                <div className="v3-metrics-row">
                  {[
                    ["成功", stats.succeeded],
                    ["失败", stats.failed],
                    ["跳过", stats.skipped],
                    ["读取行数", stats.readRows],
                    ["提交确认行数", stats.commitAckRows],
                    [
                      stats.unknownRows > 0 ? "源行数（已知）" : "源行数",
                      stats.sourceRows,
                    ],
                    /*
                     * 线程数：本次执行实际并发。取执行快照冻结的配置而非任务
                     * 当前默认值，配置改过时仍能解释当时的耗时。取不到显示 —，
                     * 不编造。
                     */
                    ["线程数", stats.threads],
                  ].map(([k, v]) => (
                    <div className="v3-metric" key={k}>
                      <span>{k}</span>
                      <b>{show(v)}</b>
                    </div>
                  ))}
                </div>
              </>
            )}
            {report && (
              <div className="grid2">
                <DonutChart
                  data={(stats.byStatus ?? []).map((r: EvidenceRow) => ({
                    name: r.status,
                    value: r.count,
                  }))}
                />
                <DonutChart
                  data={(stats.byType ?? []).map((r: EvidenceRow) => ({
                    name: r.kind,
                    value: r.count,
                  }))}
                />
              </div>
            )}
            {report &&
              ((reportData?.failureSummary ?? []).length > 0 ? (
                <div className="v3-failures">
                  <b>失败原因汇总</b>
                  {(reportData?.failureSummary ?? []).map((g: EvidenceRow) => (
                    <div className="notice danger" key={g.code}>
                      <b>
                        {g.code}
                        {g.sqlState ? ` (SQLSTATE ${g.sqlState})` : ""} ·{" "}
                        {g.count} 张表
                      </b>
                      {g.message && <div>{g.message}</div>}
                      {g.hint && <div className="hint">修复提示：{g.hint}</div>}
                      <div className="hint">
                        涉及表：{(g.tables ?? []).join("、")}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="notice">
                  {reportData?.status === "FAILED"
                    ? "本次执行失败但未记录对象级错误详情，请查看执行日志。"
                    : reportData &&
                      reportData.verificationStatus !== "PASS" &&
                      `校验状态：${show(reportData.verificationStatus)}；无对象级失败记录。`}
                </div>
              ))}
            <div className="v3-toolbar">
              <input
                placeholder="源表 / 目标表"
                aria-label="报告对象检索"
                value={keyword}
                onChange={(e) => {
                  setKeyword(e.target.value);
                  setPage(0);
                }}
              />
              <select
                aria-label="对象状态"
                value={status}
                onChange={(e) => {
                  setStatus(e.target.value);
                  setPage(0);
                }}
              >
                <option value="">全部状态</option>
                {[
                  "PENDING",
                  "RUNNING",
                  ...(cdc
                    ? ["SNAPSHOT", "STREAMING", "RECOVERING", "PAUSED"]
                    : []),
                  "SUCCEEDED",
                  "FAILED",
                  "SKIPPED",
                  "CANCELLED",
                  "NOT_RUN",
                ].map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
              <select
                value={kind}
                aria-label="对象类型"
                onChange={(e) => {
                  setKind(e.target.value);
                  setPage(0);
                }}
              >
                <option value="">全部类型</option>
                {["TABLE", "PARTITION_ROOT", "PARTITION_CHILD", "IOT"].map(
                  (s) => (
                    <option key={s}>{s}</option>
                  ),
                )}
              </select>
            </div>
            {error && (
              <div role="alert" className="notice danger">
                {error}
              </div>
            )}
            <div className="tblwrap v3-object-scroll">
              <table className="tbl v3-table v3-object-table" style={{ width: objectColumns.reduce((sum, column) => sum + column.width, 0), minWidth: "100%", tableLayout: "fixed" }}>
                <colgroup>
                  {objectColumns.map((column) => (
                    <col key={column.id} style={{ width: column.width }} />
                  ))}
                </colgroup>
                <thead>
                  <tr>
                    {objectColumns.map((column) => (
                      <th key={column.id}>{column.label}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {data?.items?.map((r) => (
                    <tr key={r.objectId}>
                      {/* 单元格顺序跟随 objectColumns，不再各写一份数组。 */}
                      {objectColumns.map((column) => {
                        const cell = renderObjectCell(column.id, r, cdc, setObject);
                        return (
                          <td key={column.id} {...cell.attrs}>
                            {cell.content}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                  {awaitingObjects && (
                    <tr>
                      <td colSpan={objectColumns.length}>
                        {/* 对象清单要读整张证据表，首屏与翻页都可能要等一拍；
                            这期间显示「没有匹配对象」会被读成「任务没产出对象」。 */}
                        <span
                          className="sy-inline-loading"
                          role="status"
                          aria-live="polite"
                        >
                          <svg
                            className="sy-spin"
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
                          正在加载对象…
                        </span>
                      </td>
                    </tr>
                  )}
                  {!awaitingObjects && !data?.items?.length && (
                    <tr>
                      <td colSpan={objectColumns.length}>没有匹配对象</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            <Pager
              data={data}
              page={page}
              size={size}
              onPage={setPage}
              onSize={setSize}
            />
            <p className="hint">
              {cdc
                ? "对象按服务端状态展示；持续同步阶段不计算完成百分比。提交与数据一致性校验分别报告。"
                : "百分比表示处理进度；成功与否以对象状态及校验结果为准。源大小为统计估计，未采集显示 —。"}
            </p>
          </div>
        </aside>
        {object && (
          <ObjectDetail
            base={`${base}/objects/${encodeURIComponent(object)}`}
            tick={tick}
            onClose={() => setObject(undefined)}
          />
        )}
      </div>
    </Overlay>
  );
}
/**
 * 渲染对象表的一格。
 *
 * <p>返回 `attrs`（目前只有 `title`）与 `content`，让调用方统一产出 `<td>`：
 * 单元格自己拼 `<td>` 的话，`title` 这类属性会在不同列之间漂移，悬停提示时有时无。
 *
 * <p>放进模块作用域而不是组件内部，是为了让"某列该显示什么"可以单独推理，也让
 * 列序（{@link objectColumnsOf}）与格子内容彻底解耦。
 */
function renderObjectCell(
  id: ObjectColumnId,
  r: EvidenceRow,
  cdc: boolean,
  onOpen: (objectId: string) => void,
): { attrs: React.TdHTMLAttributes<HTMLTableCellElement>; content: React.ReactNode } {
  const metricIndex = ["metric1", "metric2", "metric3", "metric4"].indexOf(id);
  if (metricIndex >= 0) {
    const keys = cdc ? METRIC_KEYS.cdc : METRIC_KEYS.full;
    return { attrs: {}, content: show(cdc ? (r.cdc?.[keys[metricIndex]] ?? r[keys[metricIndex]]) : r[keys[metricIndex]]) };
  }
  switch (id) {
    case "sourceName":
    case "targetName":
    case "tableKind":
    case "targetAction":
      return { attrs: { title: show(r[id]) }, content: show(r[id]) };
    case "status":
      return { attrs: { title: show(r.stage) }, content: `${r.status} / ${r.stage}` };
    case "progress":
      // 持续同步阶段没有完成百分比；快照阶段才算得出。
      if (cdc && r.stage === "STREAMING")
        return { attrs: {}, content: <span className="chip brand">持续同步</span> };
      if (cdc && typeof r.cdc?.snapshotPercent !== "number")
        return { attrs: {}, content: <span>—</span> };
      return {
        attrs: {},
        content: <Progress value={cdc ? r.cdc?.snapshotPercent : r.progressPercent} />,
      };
    case "error":
      return {
        attrs: {
          title: r.error
            ? [
                errorText(r.error),
                r.error.stage ? `阶段 ${r.error.stage}` : "",
                r.error.sqlState ? `SQLSTATE ${r.error.sqlState}` : "",
                r.error.occurredAt ?? "",
              ]
                .filter(Boolean)
                .join(" · ")
            : "",
        },
        content: errorText(r.error) ?? "—",
      };
    case "actions":
      return {
        attrs: {},
        content: (
          <button className="btn sm" onClick={() => onOpen(r.objectId)}>
            对象详情
          </button>
        ),
      };
    default:
      return { attrs: {}, content: "—" };
  }
}

/**
 * DDL 只呈现两端：源端结构 + 目标端最终结构。
 *
 * 后端按执行阶段采集三份快照：SOURCE_AT_PLAN（源，计划冻结时）、
 * TARGET_BEFORE（迁移前目标）、TARGET_AFTER（迁移后目标）。
 * 中间态 TARGET_BEFORE 只在「删除重建」时用于恢复与审计；三个按钮平铺在
 * 界面上只会让人分不清哪份才是最终结果。因此：
 *  - 源：SOURCE_AT_PLAN
 *  - 目标：优先 TARGET_AFTER（建好后），退化到 TARGET_BEFORE（已存在且未变更）
 */
export function ddlSidesOf(ddl: EvidenceRow[]) {
  const byRole = (role: string) => ddl.find((d) => d.role === role);
  const source =
    byRole("SOURCE_AT_PLAN") ?? ddl.find((d) => /^SOURCE/.test(String(d.role)));
  const after = byRole("TARGET_AFTER");
  const before = byRole("TARGET_BEFORE");
  const target = after ?? before;
  return [
    {
      side: "source" as const,
      title: "源 DDL",
      tech: "计划冻结时的源表结构",
      entry: source,
    },
    {
      side: "target" as const,
      title: "目标 DDL",
      tech: after
        ? "迁移完成后的目标表结构"
        : before
          ? "目标已存在同名对象，结构未变更"
          : "目标尚无结构快照",
      entry: target,
    },
  ];
}
function ObjectDetail({
  base,
  tick,
  onClose,
}: {
  base: string;
  tick: number;
  onClose: () => void;
}) {
  const [tab, setTab] = useState("概览"),
    [detail, setDetail] = useState<EvidenceRow>({}),
    [ddl, setDdl] = useState<EvidenceRow[]>([]),
    /** DDL 双栏各自的内容；键为 side，不再用一个 content+按钮切换。 */
    [ddlContent, setDdlContent] = useState<Record<string, EvidenceRow>>({}),
    [page, setPage] = useState(0),
    [size, setSize] = useState(10),
    [splits, setSplits] = useState<PageResult>(),
    [fields, setFields] = useState<PageResult>(),
    [fieldPage, setFieldPage] = useState(0),
    [fieldSize, setFieldSize] = useState(10),
    [fieldKeyword, setFieldKeyword] = useState(""),
    [error, setError] = useState("");

  const ddlSides = ddlSidesOf(ddl);
  const ddlIds = ddl.map((d) => String(d.id)).join(",");
  const loadedSides = Object.keys(ddlContent).join(",");
  // 分片策略摘要整行省略号截断，悬浮 title 给出全貌。
  const splitSummary = [
    detail.splitPlan?.algorithm,
    detail.splitPlan?.column,
    detail.splitPlan?.consistency,
    detail.splitPlan?.reason,
  ]
    .map((x) => show(x))
    .join(" · ");

  // 两栏内容一次拉齐：切到 DDL 即可对比，不需要先点按钮再等。
  useEffect(() => {
    if (tab !== "DDL") return;
    const pending = ddlSides.filter((s) => s.entry && !ddlContent[s.side]);
    if (pending.length === 0) return;
    let alive = true;
    void Promise.all(
      pending.map((s) =>
        request<EvidenceRow>(`${base}/ddl/${s.entry!.id}`)
          .then((row) => [s.side, row] as const)
          .catch(() => null),
      ),
    ).then((rows) => {
      if (!alive) return;
      const next: Record<string, EvidenceRow> = {};
      for (const row of rows) if (row) next[row[0]] = row[1];
      if (Object.keys(next).length) setDdlContent((c) => ({ ...c, ...next }));
    });
    return () => {
      alive = false;
    };
    // ddlIds / loadedSides 是去引用后的稳定信号，避免每次渲染重发请求。
  }, [tab, base, ddlIds, loadedSides]);
  useEffect(() => {
    let alive = true;
    void Promise.all([
      request<EvidenceRow>(base),
      request<EvidenceRow[]>(`${base}/ddl`),
      request<PageResult>(`${base}/splits?${qs(page, size)}`),
    ])
      .then(([d, dd, s]) => {
        if (alive) {
          setDetail(d);
          setDdl(dd);
          setSplits(s);
          setPage(s.page);
        }
      })
      .catch((e) => alive && setError(e.message));
    return () => {
      alive = false;
    };
  }, [base, tick, page, size]);
  useEffect(() => {
    if (tab !== "字段映射") return;
    let alive = true;
    void request<PageResult>(
      `${base}/fields?${qs(fieldPage, fieldSize, fieldKeyword)}`,
    )
      .then((r) => {
        if (alive) {
          setFields(r);
          setFieldPage(r.page);
        }
      })
      .catch((e) => alive && setError(e.message));
    return () => {
      alive = false;
    };
  }, [base, tab, fieldPage, fieldSize, fieldKeyword]);
  return (
    <Overlay onClose={onClose}>
      <div className="v3-mask v3-object-mask">
        <section
          className="v3-modal v3-object-modal"
          role="dialog"
          aria-modal="true"
          aria-label="对象详情"
        >
          <header>
            <h3>
              {show(detail.sourceName)} → {show(detail.targetName)}
            </h3>
            <button className="btn" onClick={onClose}>
              关闭对象
            </button>
          </header>
          <div className="v3-body">
            {/*
              分段控件（iOS 风格）：五个页签等宽、彼此无间隔、各自无圆角；
              选中态是一条共享滑块按页签序平移，而不是逐按钮换色。
            */}
            <div className="seg-tabs" role="tablist" aria-label="对象详情分区">
              <span
                className="seg-thumb"
                aria-hidden="true"
                style={{
                  width: `calc((100% - 6px) / ${DETAIL_TABS.length})`,
                  transform: `translateX(${Math.max(0, DETAIL_TABS.indexOf(tab)) * 100}%)`,
                }}
              />
              {DETAIL_TABS.map((s) => (
                <button
                  type="button"
                  role="tab"
                  aria-selected={s === tab}
                  className={`seg-tab${s === tab ? " is-active" : ""}`}
                  key={s}
                  onClick={() => setTab(s)}
                >
                  {s}
                </button>
              ))}
            </div>
            {error && <p role="alert">{error}</p>}
            {tab === "概览" && (
              <dl className="v3-kv">
                {[
                  ["源对象", detail.sourceName],
                  ["目标对象", detail.targetName],
                  ["表类型", detail.tableKind],
                  ["目标策略", detail.targetAction],
                  ...(detail.mapping?.condition
                    ? [["增量条件", conditionLabel(detail.mapping.condition)]]
                    : []),
                  ...(detail.mapping?.rollback?.enabled
                    ? [
                        [
                          "目标删除条件",
                          conditionLabel(detail.mapping.rollback),
                        ],
                        [
                          "预计删除行数（保存时）",
                          detail.mapping.rollbackEstimatedRows,
                        ],
                        /*
                         * 删除前实时统计。它和"保存时预计"分开显示是刻意的：
                         * 两者不等说明预检之后目标表被改过（实测过这种情况），
                         * 只留一个数字会让"为什么删的和预计不一样"无从解释。
                         */
                        [
                          "删除前实测行数",
                          detail.mapping.rollbackLiveRows ??
                            (detail.mapping.rollbackLiveCountedAt
                              ? "未统计"
                              : "—"),
                        ],
                        ...(detail.mapping.rollbackEstimateDrifted
                          ? [
                              [
                                "预检后数据已变化",
                                "实测与保存时预计不一致，以实测为准",
                              ] as [string, string],
                            ]
                          : []),
                        [
                          "删除状态",
                          detail.mapping.rollbackExecution?.status ?? "未执行",
                        ],
                        [
                          "实际删除行数",
                          detail.mapping.rollbackExecution?.deletedRows,
                        ],
                      ]
                    : []),
                  ...(detail.mapping?.cdc
                    ? [
                        [
                          "CDC 源键",
                          detail.mapping.cdc.keyColumns?.join(", ") ||
                            "自动识别",
                        ],
                        [
                          "快照分片列",
                          detail.mapping.cdc.snapshotSplitColumn || "自动选择",
                        ],
                        ["捕获实例", detail.mapping.cdc.captureInstance],
                        [
                          "Replica identity",
                          detail.mapping.cdc.replicaIdentity,
                        ],
                        ["补充日志", detail.mapping.cdc.supplementalLogging],
                      ]
                    : []),
                  ["状态", detail.status],
                  ["阶段", detail.stage],
                  ["源行数", detail.sourceRows],
                  [detail.mapping?.cdc ? "读取事件" : "读取行数", detail.mapping?.cdc ? detail.readEvents : detail.readRows],
                  [detail.mapping?.cdc ? "写入事件" : "写入尝试", detail.mapping?.cdc ? detail.writeEvents : detail.writeAttemptRows],
                  [detail.mapping?.cdc ? "提交确认事件" : "提交确认行数", detail.mapping?.cdc ? detail.commitAckEvents : detail.commitAckRows],
                  ["源估计字节", detail.estimatedBytes],
                  ["迁移字节", detail.payloadBytes],
                  ["开始时间", formatDateTime(detail.startedAt)],
                  ["结束时间", formatDateTime(detail.finishedAt)],
                  ["统计质量", detail.quality],
                ].map(([k, v]) => (
                  <React.Fragment key={k}>
                    <dt>{k}</dt>
                    <dd>{show(v)}</dd>
                  </React.Fragment>
                ))}
              </dl>
            )}
            {tab === "字段映射" && (
              <>
                <input
                  aria-label="详情字段检索"
                  placeholder="源字段 / 目标字段"
                  value={fieldKeyword}
                  onChange={(e) => {
                    setFieldKeyword(e.target.value);
                    setFieldPage(0);
                  }}
                />
                <div className="tblwrap">
                  <table className="tbl v3-table">
                    <thead>
                      <tr>
                        {[
                          "源字段",
                          "目标字段",
                          "目标类型",
                          "转换规则",
                          "可空",
                        ].map((x) => (
                          <th key={x}>{x}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {fields?.items.map((r, i) => (
                        <tr key={i}>
                          {[
                            "sourceColumn",
                            "targetColumn",
                            "targetType",
                            "converter",
                            "nullable",
                          ].map((k) => (
                            <td key={k} title={show(r[k])}>
                              {show(r[k])}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <Pager
                  data={fields}
                  page={fieldPage}
                  size={fieldSize}
                  onPage={setFieldPage}
                  onSize={setFieldSize}
                />
              </>
            )}
            {tab === "分片" && (
              <>
                <div className="notice" title={splitSummary}>
                  {show(detail.splitPlan?.algorithm)} ·{" "}
                  {show(detail.splitPlan?.column)} ·{" "}
                  {show(detail.splitPlan?.consistency)} ·{" "}
                  {show(detail.splitPlan?.reason)}
                </div>
                <div className="tblwrap">
                  <table className="tbl v3-table">
                    <thead>
                      <tr>
                        {["分片", "策略", "状态", "读取", "提交", "错误"].map(
                          (s) => (
                            <th key={s}>{s}</th>
                          ),
                        )}
                      </tr>
                    </thead>
                    <tbody>
                      {splits?.items.map((r) => (
                        <tr key={r.splitId}>
                          {[
                            "splitId",
                            "algorithm",
                            "status",
                            "readRows",
                            "commitAckRows",
                          ].map((k) => (
                            <td key={k} title={show(r[k])}>
                              {show(r[k])}
                            </td>
                          ))}
                          <td title={show(r.error)}>
                            {r.error?.message ??
                              (r.error ? show(r.error) : "—")}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <Pager
                  data={splits}
                  page={page}
                  size={size}
                  onPage={setPage}
                  onSize={setSize}
                />
              </>
            )}
            {tab === "DDL" && (
              <div className="v3-ddl-pair">
                {ddlSides.map(({ side, title, tech, entry }) => {
                  const body = entry ? ddlContent[side] : undefined;
                  return (
                    <section className="v3-ddl-col" key={side}>
                      <header className="v3-ddl-head">
                        <b>{title}</b>
                        {entry && (
                          <span className={`chip ${entry.status === "AVAILABLE" ? "ok" : "neutral"}`}>
                            {entry.status === "AVAILABLE" ? "已采集" : show(entry.status)}
                          </span>
                        )}
                      </header>
                      <p className="v3-ddl-tech">{tech}</p>
                      {!entry ? (
                        <div className="v3-ddl-empty">尚未采集</div>
                      ) : !body ? (
                        <div className="v3-ddl-empty">读取中…</div>
                      ) : (
                        <>
                          <SqlCodeBlock
                            sql={body.content}
                            className="v3-code v3-ddl-code"
                            ariaLabel={`${title} DDL`}
                            emptyText={show(body.error ?? body.status)}
                          />
                          <p className="v3-ddl-meta">
                            {show(body.provider)} · {show(body.contentHash)} ·{" "}
                            {show(body.capturedAt)}
                          </p>
                        </>
                      )}
                    </section>
                  );
                })}
              </div>
            )}
            {tab === "错误与校验" && (
              <>
                <div className="v3-verify-status">
                  <span
                    className={`chip ${
                      detail.status === "FAILED"
                        ? "danger"
                        : terminal.has(detail.status)
                          ? "ok"
                          : "brand"
                    }`}
                  >
                    {terminal.has(detail.status) ? detail.status : "执行中"}
                  </span>
                  <span className="hint">统计质量 {show(detail.quality)}</span>
                </div>
                {/*
                  错误卡片：错误码与可重试性定调，错误消息（失败原因）放大展示，
                  阶段 / SQLSTATE / 数据库错误码 / 时间归入次级元信息行。
                */}
                {detail.error ? (
                  <div className="v3-error-card">
                    <div className="v3-error-head">
                      <b className="v3-error-code">
                        {detail.error.code ?? "OBJECT_FAILED"}
                      </b>
                      {detail.error.retryable != null && (
                        <span
                          className={`chip ${detail.error.retryable ? "warn" : "ghost"}`}
                        >
                          {detail.error.retryable ? "可重试" : "不可重试"}
                        </span>
                      )}
                    </div>
                    <p className="v3-error-msg">
                      {detail.error.message || "未记录错误消息，请查看执行日志。"}
                    </p>
                    <div className="v3-error-meta">
                      {[
                        detail.error.stage ? `失败阶段 ${detail.error.stage}` : "",
                        detail.error.sqlState
                          ? `SQLSTATE ${detail.error.sqlState}`
                          : "",
                        detail.error.vendorCode != null
                          ? `数据库错误码 ${show(detail.error.vendorCode)}`
                          : "",
                        detail.error.occurredAt
                          ? `发生时间 ${show(detail.error.occurredAt)}`
                          : "",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                  </div>
                ) : (
                  <p className="hint">该对象没有记录错误详情。</p>
                )}
                {(detail.validations ?? []).length > 0 ? (
                  <div className="tblwrap">
                    <table className="tbl v3-table">
                      <thead>
                        <tr>
                          {["校验项", "预期", "实际", "结果", "原因", "时间"].map(
                            (x) => (
                              <th key={x}>{x}</th>
                            ),
                          )}
                        </tr>
                      </thead>
                      <tbody>
                        {detail.validations.map((v: EvidenceRow, i: number) => {
                          const reason = validationReasonOf(v);
                          return (
                            <tr key={i}>
                              <td title={show(v.metric)}>{show(v.metric)}</td>
                              <td title={show(v.expected_value)}>
                                {show(v.expected_value)}
                              </td>
                              <td title={show(v.actual_value)}>
                                {show(v.actual_value)}
                              </td>
                              <td title={show(v.status)}>
                                <span className={`chip ${validationChipOf(v.status)}`}>
                                  {show(v.status)}
                                </span>
                              </td>
                              <td
                                title={
                                  reason
                                    ? `预期 ${show(v.expected_value)}，实际 ${show(v.actual_value)}`
                                    : v.evidence_hash
                                      ? `证据指纹 ${show(v.evidence_hash)}`
                                      : ""
                                }
                              >
                                {reason || "—"}
                              </td>
                              <td title={show(v.created_at)}>{show(v.created_at)}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="hint">该对象没有校验记录。</p>
                )}
              </>
            )}
          </div>
        </section>
      </div>
    </Overlay>
  );
}
