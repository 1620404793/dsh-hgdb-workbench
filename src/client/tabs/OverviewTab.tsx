/**
 * 工作台总览 — 只渲染后端真实聚合数据与真实任务列表。
 * 任务动态的六个列表全部走服务端分页 + 检索；任何一项为空时显示诚实的空态文案。
 * 图表区以「趋势 + 待办 + 结构 + 明细」组织：占比不再各自占据一张环图。
 */
import React, { FormEvent, useEffect, useState } from "react";
import {
  request,
  type Overview,
  type OverviewTask,
  type OverviewTaskBucket,
  type OverviewTaskPage,
} from "../api.ts";
import type { WorkspaceState } from "../useWorkspace.tsx";
import {
  CHART_OK,
  CHART_PALETTE,
  CHART_RISK,
  DonutBreakdown,
  HBarCompareChart,
  RadarHealthChart,
  StackedBarChart,
  type ChartSeries,
} from "../components/charts.tsx";
import { databaseColors, databaseNames } from "../display.ts";
import type { Tab } from "../types.ts";

const SYNC_CATEGORY_LABEL: Record<string, string> = {
  FULL: "全量",
  SCHEDULED_INCREMENTAL: "定时增量（已停用）",
  SCHEDULED_INCREMENTAL_LEGACY: "历史·定时增量",
  CONDITION_INCREMENTAL: "指定条件增量",
  CDC: "实时增量",
  MULTI_TABLE: "多表",
};

const TASK_STATUS_LABEL: Record<string, string> = {
  DRAFT: "草稿",
  PENDING: "待执行",
  PRECHECKING: "预检中",
  // 预检阻断：配置存在但跑不通，任务确实建了、也从未发起过执行。
  PRECHECK_FAILED: "预检失败",
  READY: "待执行",
  APPROVED: "待执行",
  WAIT_APPROVAL: "待确认",
  RUNNING: "执行中",
  PAUSED: "已暂停",
  VERIFYING: "校验中",
  SUCCEEDED: "成功",
  FAILED: "失败",
  CANCELLED: "已取消",
  ROLLED_BACK: "已回滚",
  UNKNOWN_OUTCOME: "结果未确认",
  // 历史任务：由 sync_task 补成的只读配置行，状态取旧任务终态。
  LEGACY: "历史任务",
};

/**
 * 任务状态徽标的配色（仅影响显示）：失败红、待确认/结果未确认黄、终止类灰、
 * 进行中/待执行用品牌色，成功沿用默认绿。未列出的状态保持默认样式。
 */
const TASK_STATUS_CHIP: Record<string, string> = {
  FAILED: "risk",
  PRECHECK_FAILED: "risk",
  UNKNOWN_OUTCOME: "warn",
  WAIT_APPROVAL: "warn",
  CANCELLED: "neutral",
  ROLLED_BACK: "neutral",
  DRAFT: "neutral",
  LEGACY: "neutral",
  PENDING: "blue",
  READY: "blue",
  APPROVED: "blue",
  PRECHECKING: "blue",
  RUNNING: "blue",
  VERIFYING: "blue",
  PAUSED: "warn",
};

const DOMAIN_LABEL: Record<OverviewTask["domain"], string> = {
  SYNC: "迁移",
  REWRITE: "改写",
  DEPLOYMENT: "结构迁移",
};

/** 告警级别来自监控规则的落库判定；未知级别按原值展示，不隐藏。 */
const ALERT_LEVEL_LABEL: Record<string, string> = {
  critical: "严重",
  warn: "预警",
  warning: "预警",
  info: "提示",
};

/** 级别配色：严重/预警不再共用同一红色，一眼能分出轻重。 */
const ALERT_LEVEL_COLOR: Record<string, string> = {
  critical: CHART_RISK,
  warn: "#d48b30",
  warning: "#d48b30",
  info: CHART_PALETTE[0],
};

const LEVEL_ORDER = ["critical", "warn", "warning", "info"];
const FALLBACK_COLOR = "#a8a29e";

/** 状态着色：成功/失败一眼可辨，其余状态用中性色，避免整图都是红绿。 */
const STATUS_COLOR: Record<string, string> = {
  SUCCEEDED: CHART_OK,
  FAILED: CHART_RISK,
  CANCELLED: FALLBACK_COLOR,
  ROLLED_BACK: FALLBACK_COLOR,
  UNKNOWN_OUTCOME: CHART_PALETTE[2],
  PENDING: CHART_PALETTE[0],
  READY: CHART_PALETTE[0],
  WAIT_APPROVAL: CHART_PALETTE[3],
  PRECHECKING: CHART_PALETTE[3],
  // 预检失败用橙色警示而不是失败红：它是配置问题，还没产生一次真实执行。
  PRECHECK_FAILED: "#d48b30",
  RUNNING: CHART_PALETTE[4],
  VERIFYING: CHART_PALETTE[1],
  PAUSED: CHART_PALETTE[2],
  DRAFT: FALLBACK_COLOR,
};

const TASK_TABS: {
  id: OverviewTaskBucket;
  label: string;
  empty: string;
  /** 搜索框占位符：直接拼页签名会读成「搜索结构迁移未执行任务」，每项单独给一句。 */
  hint: string;
}[] = [
  {
    id: "NOT_REWRITTEN",
    label: "未改写",
    empty: "暂无未改写任务",
    hint: "搜索未改写任务",
  },
  {
    id: "PENDING_MIGRATION",
    label: "结构迁移未执行",
    empty: "暂无未执行的结构迁移任务",
    hint: "搜索结构迁移任务",
  },
  { id: "FAILED", label: "失败任务", empty: "暂无失败任务", hint: "搜索失败任务" },
];

const METRIC_CARDS: {
  key: keyof Overview["metrics"];
  label: string;
  icon: string;
  tone: string;
  tab: Tab;
}[] = [
  { key: "datasourceTotal", label: "数据源总量", icon: "◈", tone: "blue", tab: "数据源" },
  { key: "syncTaskTotal", label: "结构迁移任务总量", icon: "⇄", tone: "green", tab: "迁移" },
  { key: "rewriteTaskTotal", label: "改写任务总量", icon: "⌘", tone: "purple", tab: "SQL 改写" },
  { key: "inspectionReportTotal", label: "巡检报告总量", icon: "◇", tone: "orange", tab: "巡检" },
  { key: "alertEventTotal", label: "告警事件总量", icon: "▲", tone: "red", tab: "监控" },
];

/** One alert row as {@code GET /alerts} returns it; only the fields this page reads. */
interface AlertRow {
  id: string;
  datasourceId?: string;
  rule?: string;
  level?: string;
  status?: string;
  message?: string;
  createdAt?: string;
}

/** One day of {@code GET /alerts/timeline}: the date plus a count per level. */
interface AlertTrendPoint {
  day?: string;
  total?: number;
  [level: string]: unknown;
}

/** Tolerates a malformed payload (array / null) so the dashboard never crashes. */
function list<T>(value: T[] | undefined): T[] {
  return Array.isArray(value) ? value : [];
}

function labelOf(map: Record<string, string>, value: string): string {
  return map[value] ?? value ?? "—";
}

function levelRank(level: string): number {
  const index = LEVEL_ORDER.indexOf(level);
  return index < 0 ? LEVEL_ORDER.length : index;
}

/** "2026-11-18T03:00:00Z" → "11-18 03:00"; anything else is shown untouched. */
function shortTime(value?: string): string {
  if (!value) return "—";
  const at = value.indexOf("T");
  return at > 0 ? `${value.slice(5, at)} ${value.slice(at + 1, at + 6)}` : value;
}

/**
 * 连接状态只反映最近一次真实检测：OK / FAILED / UNKNOWN（从未检测）。
 * 未检测显示 —，时间与失败原因只进悬浮提示，不在表格里展开。
 */
function ConnectionState({
  status,
  at,
  reason,
}: {
  status?: string;
  at?: string | null;
  reason?: string | null;
}) {
  const when = at ? `最近检测：${shortTime(at)}` : "尚未执行连接检测";
  if (status === "OK")
    return (
      <span className="ov-health-ok" title={when}>
        正常
      </span>
    );
  if (status === "FAILED")
    return (
      <span className="ov-health-bad" title={reason ? `${when} · ${reason}` : when}>
        异常
      </span>
    );
  return (
    <span className="ov-health-muted" title={when}>
      —
    </span>
  );
}

function TaskTable({
  items,
  onOpen,
}: {
  items: OverviewTask[];
  onOpen: (item: OverviewTask) => void;
}) {
  return (
    <table className="ov-table">
      <thead>
        <tr>
          <th>任务ID</th>
          <th>类型</th>
          <th>状态</th>
          <th>数据源</th>
          <th>创建时间</th>
          <th>说明</th>
        </tr>
      </thead>
      <tbody>
        {items.map((item) => (
          <tr
            key={`${item.domain}-${item.taskId}`}
            tabIndex={0}
            onClick={() => onOpen(item)}
            onKeyDown={(e) => {
              if (e.key === "Enter") onOpen(item);
            }}
          >
            <td className="ov-cell-id" title={item.name || item.taskId}>
              {item.taskId}
            </td>
            <td>
              {item.domain === "DEPLOYMENT"
                ? "结构迁移"
                : `${DOMAIN_LABEL[item.domain] ?? item.domain} · ${labelOf(SYNC_CATEGORY_LABEL, item.mode)}`}
            </td>
            <td>
              <span className={TASK_STATUS_CHIP[item.status] ? `chip ${TASK_STATUS_CHIP[item.status]}` : "chip"}>
                {labelOf(TASK_STATUS_LABEL, item.status)}
              </span>
            </td>
            <td title={item.targetName ? `${item.datasourceName} → ${item.targetName}` : item.datasourceName}>
              {item.datasourceName || "—"}
            </td>
            <td className="ov-cell-time">{item.createdAt}</td>
            <td className="ov-cell-note" title={item.message || ""}>
              {item.message || "—"}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** 100% 结构条：一行一个维度，条内按段占比，图例带真实计数。 */
function DistributionRow({
  label,
  segments,
  emptyText,
}: {
  label: string;
  segments: { name: string; value: number; color?: string }[];
  emptyText: string;
}) {
  const rows = segments.filter((item) => item.value > 0);
  const total = rows.reduce((sum, item) => sum + item.value, 0);
  const colorOf = (item: { color?: string }, index: number) =>
    item.color ?? CHART_PALETTE[index % CHART_PALETTE.length];
  return (
    <div className="ov-dist-row">
      <div className="ov-dist-head">
        <span className="ov-dist-label">{label}</span>
        {total > 0 && <span className="ov-dist-total">共 {total}</span>}
      </div>
      {total > 0 ? (
        <>
          <div className="ov-dist-bar" role="img" aria-label={`${label}结构分布`}>
            {rows.map((item, index) => (
              <i
                key={`${item.name}-${index}`}
                style={{
                  width: `${(item.value / total) * 100}%`,
                  background: colorOf(item, index),
                }}
                title={`${item.name} ${item.value}`}
              />
            ))}
          </div>
          <div className="ov-dist-legend">
            {rows.map((item, index) => (
              <span key={`${item.name}-${index}`}>
                <i style={{ background: colorOf(item, index) }} />
                {item.name} {item.value}
              </span>
            ))}
          </div>
        </>
      ) : (
        <div className="ov-dist-empty">{emptyText}</div>
      )}
    </div>
  );
}

/** 轻量状态行：空态用对勾，读取失败用叹号，避免再出现一整块空白。 */
function AttentionEmpty({ error, children }: { error?: boolean; children: React.ReactNode }) {
  return (
    <div className={error ? "ov-attn-empty error" : "ov-attn-empty"} role={error ? "status" : undefined}>
      {error ? (
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <circle cx="8" cy="8" r="6.4" fill="none" stroke="currentColor" strokeWidth="1.3" />
          <path d="M8 4.8v3.7M8 11.2v.1" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
      ) : (
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <circle cx="8" cy="8" r="6.4" fill="none" stroke="currentColor" strokeWidth="1.3" />
          <path
            d="m5.2 8.1 1.9 1.9 3.7-3.9"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )}
      <span>{children}</span>
    </div>
  );
}

export function OverviewTab({ state }: { state: WorkspaceState }) {
  const { overview, jumpToSyncTask, jumpToRewrite, jumpToMigration } = state;
  const [bucket, setBucket] = useState<OverviewTaskBucket>("NOT_REWRITTEN");
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(10);
  const [search, setSearch] = useState("");
  const [keyword, setKeyword] = useState("");
  const [items, setItems] = useState<OverviewTask[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const metrics = overview?.metrics;

  const [trend, setTrend] = useState<AlertTrendPoint[]>([]);
  const [trendError, setTrendError] = useState("");
  const [openAlerts, setOpenAlerts] = useState<AlertRow[]>([]);
  const [alertError, setAlertError] = useState("");
  const [failedTasks, setFailedTasks] = useState<OverviewTask[]>([]);
  // null = 尚未取到结果；0 是真实的无失败任务，两者在徽标上要区分开。
  const [failedTotal, setFailedTotal] = useState<number | null>(null);
  const [failedError, setFailedError] = useState("");

  const health = list(overview?.datasourceHealth);
  const dsByType = list(overview?.datasourceByType).map((item) => ({
    name: databaseNames[item.type] ?? item.type,
    value: item.count,
    color: databaseColors[item.type] ?? FALLBACK_COLOR,
  }));
  // 结构迁移任务状态：取 deployment_plan 的 REWRITE_BATCH scope，与指标卡总量、失败桶同源。
  const migrationStatus = list(overview?.migrationTaskByStatus).map((item) => ({
    name: labelOf(TASK_STATUS_LABEL, item.status),
    value: item.count,
    color: STATUS_COLOR[item.status] ?? FALLBACK_COLOR,
  }));
  const rewriteBatches = list(overview?.rewriteBatchByDatasource).map((item) => ({
    name: item.datasourceName,
    succeeded: item.succeeded,
    failed: item.failed,
  }));
  const rewriteStatus = list(overview?.rewriteTaskByStatus).map((item) => ({
    name: labelOf(TASK_STATUS_LABEL, item.status),
    value: item.count,
    color: STATUS_COLOR[item.status] ?? FALLBACK_COLOR,
  }));
  // 结构发布行与指标卡/环图统一口径：都取 deployment_plan，不再用 ddl_deployment。
  const deploymentStatus = list(overview?.migrationTaskByStatus).map((item) => ({
    name: labelOf(TASK_STATUS_LABEL, item.status),
    value: item.count,
    color: STATUS_COLOR[item.status] ?? FALLBACK_COLOR,
  }));
  // 巡检报告与告警事件都按数据源（节点）看数量分布：状态构成要求先汇总状态再读图，
  // 而「哪个节点报告最多 / 告警最多」才是这两张卡要回答的问题，也与健康表同一批行。
  const inspectionNodes = list(overview?.inspectionByDatasource).map((item) => ({
    name: item.datasourceName,
    value: item.count,
  }));
  const alertNodes = list(overview?.alertByDatasource).map((item) => ({
    name: item.datasourceName,
    value: item.count,
  }));
  // 健康画像只用真实成功率/正常率；没有样本的轴返回 null，由图表排除而不是补 0。
  const successRate = (rows: { status: string; count: number }[]) => {
    const total = rows.reduce((sum, row) => sum + row.count, 0);
    if (total <= 0) return null;
    const succeeded = rows
      .filter((row) => row.status === "SUCCEEDED")
      .reduce((sum, row) => sum + row.count, 0);
    return (succeeded / total) * 100;
  };
  const testedDatasources = health.filter(
    (row) => row.connectionStatus === "OK" || row.connectionStatus === "FAILED",
  );
  const connectionRate = testedDatasources.length
    ? (testedDatasources.filter((row) => row.connectionStatus === "OK").length /
        testedDatasources.length) *
      100
    : null;
  const healthAxes = [
    { label: "结构迁移成功", value: successRate(list(overview?.migrationTaskByStatus)) },
    { label: "改写成功", value: successRate(list(overview?.rewriteTaskByStatus)) },
    { label: "发布成功", value: successRate(list(overview?.deploymentByStatus)) },
    { label: "连接正常", value: connectionRate },
  ];
  const untestedDatasources = health.length - testedDatasources.length;
  const missingAxes = healthAxes.filter((axis) => axis.value === null).map((axis) => axis.label);
  const radarNote = [
    missingAxes.length ? `无样本：${missingAxes.join("、")}，不参与绘制` : "",
    connectionRate !== null && untestedDatasources > 0
      ? `连接正常率按 ${testedDatasources.length} 个已检测数据源计算，${untestedDatasources} 个未检测不计入`
      : "",
  ]
    .filter(Boolean)
    .join("；");

  const trendLevels = Array.from(
    new Set(
      trend.flatMap((point) =>
        Object.keys(point).filter((key) => key !== "day" && key !== "total"),
      ),
    ),
  ).sort((a, b) => levelRank(a) - levelRank(b));
  const trendCategories = trend.map((point) => String(point.day ?? "").slice(5));
  const trendSeries: ChartSeries[] = trendLevels.map((level) => ({
    label: ALERT_LEVEL_LABEL[level] ?? level,
    color: ALERT_LEVEL_COLOR[level] ?? FALLBACK_COLOR,
    values: trend.map((point) => Number(point[level]) || 0),
  }));

  useEffect(() => {
    /*
     * overview 由 workspace 的 refresh() 先读 /runtime/service 再拉取，是「Java 已就绪」
     * 的唯一可靠信号。这里等它出现再发请求：否则冷启动首屏会在 JVM 还没起来时抢跑，
     * 拿到 5xx 后就地弹「操作失败」，而几百毫秒后同样的一次刷新又是好的。
     */
    if (!overview) return;
    let cancelled = false;
    setLoading(true);
    setError("");
    const query = new URLSearchParams({
      bucket,
      page: String(page),
      pageSize: String(pageSize),
    });
    if (keyword) query.set("keyword", keyword);
    request<OverviewTaskPage>(`/overview/tasks?${query.toString()}`)
      .then((data) => {
        if (cancelled) return;
        const rows = list(data.items);
        const count = data.total ?? 0;
        // 末页数据被删空时回到允许的最后一页，避免停在一个空页。
        if (!rows.length && page > 0 && count > 0) {
          setPage(Math.max(0, Math.ceil(count / pageSize) - 1));
          return;
        }
        setItems(rows);
        setTotal(count);
      })
      .catch((failure) => {
        if (cancelled) return;
        setItems([]);
        setTotal(0);
        setError(failure instanceof Error ? failure.message : "任务列表读取失败");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [overview, bucket, page, pageSize, keyword]);

  // 趋势与待办复用已上线的告警/任务接口；失败时只隐藏该块，不用占位数字。
  useEffect(() => {
    if (!overview) return;
    let cancelled = false;
    setTrendError("");
    setAlertError("");
    setFailedError("");
    request<AlertTrendPoint[]>("/alerts/timeline?days=7")
      .then((rows) => {
        if (!cancelled) setTrend(list(rows));
      })
      .catch((failure) => {
        if (cancelled) return;
        setTrend([]);
        setTrendError(failure instanceof Error ? failure.message : "告警趋势读取失败");
      });
    request<AlertRow[]>("/alerts?status=OPEN&limit=3")
      .then((rows) => {
        if (!cancelled) setOpenAlerts(list(rows));
      })
      .catch(() => {
        if (!cancelled) {
          setOpenAlerts([]);
          setAlertError("未关闭告警读取失败");
        }
      });
    // pageSize 只接受 10/20/50（PageRules 校验），传 3 会被 400 拒绝；
    // 取一页 10 条后在卡片里展示前 3 条，小计仍用服务端 total。
    request<OverviewTaskPage>("/overview/tasks?bucket=FAILED&page=0&pageSize=10")
      .then((data) => {
        if (cancelled) return;
        setFailedTasks(list(data.items).slice(0, 3));
        setFailedTotal(data.total ?? 0);
        // 成功后必须清掉上一次失败留下的文案：这个 effect 只在 overview 变化时跑一次，
        // 冷启动早期若抢跑失败过，不重置就会永久显示「读取失败」而数据其实是好的。
        setFailedError("");
      })
      .catch(() => {
        if (!cancelled) {
          setFailedTasks([]);
          setFailedTotal(null);
          setFailedError("失败任务读取失败");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [overview]);

  const activeTab = TASK_TABS.find((entry) => entry.id === bucket)!;
  const pages = Math.max(1, Math.ceil(total / pageSize));

  // 关键词跟随当前页签：切换页签不清空搜索，服务端按 bucket 在对应列表内过滤。
  function switchTab(next: OverviewTaskBucket) {
    setBucket(next);
    setPage(0);
  }

  function submitSearch(e: FormEvent) {
    e.preventDefault();
    setPage(0);
    setKeyword(search.trim());
  }

  function openTask(item: OverviewTask) {
    if (item.domain === "SYNC") jumpToSyncTask(item.taskId);
    else if (item.domain === "REWRITE") jumpToRewrite(item.taskId);
    // 结构迁移有自己的报告，按计划 ID 打开，不再落到改写页签的通用入口。
    else jumpToMigration(item.taskId);
  }

  return (
    <>
      {/* Metrics come first: they answer "is anything wrong?" at a glance. */}
      <div className="ov-metrics">
        {METRIC_CARDS.map((card) => (
          <div
            className="ov-metric-card clickable"
            key={card.key}
            role="button"
            tabIndex={0}
            aria-label={`查看${card.label}`}
            title={`打开${card.tab}`}
            onClick={() => state.setTab(card.tab)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                state.setTab(card.tab);
              }
            }}
          >
            <span className={`ov-metric-icon ${card.tone}`} aria-hidden="true">
              {card.icon}
            </span>
            <div>
              <div className="ov-metric-value">{metrics?.[card.key] ?? 0}</div>
              <div className="ov-metric-label">{card.label}</div>
              {card.key === "alertEventTotal" && (
                <div className="ov-metric-note">
                  未关闭 {metrics?.alertOpenTotal ?? 0} · 已恢复{" "}
                  {metrics?.alertResolvedTotal ?? 0}
                </div>
              )}
            </div>
          </div>
        ))}
      </div>

      <div className="info-box">
        <div className="info-box-main">
          <span className="info-box-bolt" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="22" height="22" focusable="false">
              <defs>
                <linearGradient id="bolt-fill" x1="0.2" y1="0" x2="0.8" y2="1">
                  <stop offset="0%" stopColor="#ffe680" />
                  <stop offset="45%" stopColor="#ffc63d" />
                  <stop offset="100%" stopColor="#f59f00" />
                </linearGradient>
              </defs>
              <path
                d="M13.6 1.6 3.4 13.6h5.9L8.6 22.4 20.6 9.7h-6.2z"
                fill="url(#bolt-fill)"
              />
              <path
                className="bolt-flash"
                d="M13.6 1.6 3.4 13.6h5.9L8.6 22.4 20.6 9.7h-6.2z"
                fill="#fffdf0"
              />
            </svg>
            <i className="bolt-spark a" />
            <i className="bolt-spark b" />
          </span>
          <div>
            <strong>从连接数据库开始</strong>
            <small>添加数据源后测试连接。SQL 改写也可以直接粘贴文本开始。</small>
          </div>
        </div>
        <button
          className="primary"
          onClick={() => {
            state.setTab("数据源");
            state.setSourceFormOpen(true);
          }}
        >
          ＋ 新建数据源
        </button>
      </div>

      <article>
        <div className="cardhead">
          <h3>任务动态</h3>
        </div>
        <div className="ov-tabbar">
          <div className="ov-tabs" role="group" aria-label="总览任务列表">
            {TASK_TABS.map((entry) => (
              <button
                type="button"
                key={entry.id}
                aria-pressed={bucket === entry.id}
                className={bucket === entry.id ? "ov-tab active" : "ov-tab"}
                onClick={() => switchTab(entry.id)}
              >
                {entry.label}
              </button>
            ))}
          </div>
          <form className="ov-search" role="search" onSubmit={submitSearch}>
            <input
              aria-label="搜索任务"
              placeholder={activeTab.hint}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <button type="submit" disabled={loading}>
              搜索
            </button>
          </form>
        </div>
        <div className="ov-task-list">
          {error ? (
            <div className="hgdb-empty">{error}</div>
          ) : loading ? (
            <div className="hgdb-empty">加载中…</div>
          ) : items.length ? (
            <TaskTable items={items} onOpen={openTask} />
          ) : (
            <div className="hgdb-empty">{activeTab.empty}</div>
          )}
        </div>
        <div className="ov-pager">
          <span className="ov-total">共 {total} 条</span>
          <label className="ov-pagesize pagesize-inline">
            每页
            <select
              aria-label="任务每页条数"
              value={pageSize}
              onChange={(e) => {
                setPageSize(Number(e.target.value));
                setPage(0);
              }}
            >
              <option value={10}>10</option>
              <option value={20}>20</option>
              <option value={50}>50</option>
            </select>
            条
          </label>
          <span className="ov-page-info">
            第 {Math.min(page + 1, pages)} / {pages} 页
          </span>
          <button
            type="button"
            disabled={loading || page <= 0}
            onClick={() => setPage((p) => Math.max(0, p - 1))}
          >
            上一页
          </button>
          <button
            type="button"
            disabled={loading || page >= pages - 1}
            onClick={() => setPage((p) => p + 1)}
          >
            下一页
          </button>
        </div>
      </article>

      <div className="ov-chart-grid">
        <article className="ov-chart-card ov-span-8">
          <h3>近 7 天告警趋势</h3>
          {trendError ? (
            <div className="ov-chart-empty">{trendError}</div>
          ) : (
            <StackedBarChart
              categories={trendCategories}
              series={trendSeries}
              emptyText="近 7 天暂无告警"
              height={200}
            />
          )}
        </article>

        <article className="ov-chart-card ov-span-4 ov-attn-card">
          <h3>需要关注</h3>
          <div className="ov-attn">
            <div className="ov-attn-group">
              <div className="ov-attn-head">
                <span className="ov-attn-head-title">
                  <i className="ov-attn-head-dot alert" aria-hidden="true" />
                  未关闭告警
                </span>
                <span className="ov-attn-badge">
                  {alertError || !metrics ? "—" : metrics.alertOpenTotal}
                </span>
              </div>
              {alertError ? (
                <AttentionEmpty error>{alertError}</AttentionEmpty>
              ) : openAlerts.length ? (
                openAlerts.map((alert) => {
                  const level = alert.level ?? "";
                  const title = alert.message || alert.rule || "告警事件";
                  return (
                    <div
                      key={alert.id}
                      className="ov-attn-row"
                      role="button"
                      tabIndex={0}
                      title={`${labelOf(ALERT_LEVEL_LABEL, level)} · ${alert.rule || "—"} · ${title}`}
                      onClick={() => state.setTab("监控")}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          state.setTab("监控");
                        }
                      }}
                    >
                      <i
                        className="ov-attn-dot"
                        aria-hidden="true"
                        style={{
                          background: ALERT_LEVEL_COLOR[level] ?? FALLBACK_COLOR,
                        }}
                      />
                      <span className="ov-attn-title">{title}</span>
                      <span className="ov-attn-side">{shortTime(alert.createdAt)}</span>
                    </div>
                  );
                })
              ) : (
                <AttentionEmpty>暂无未关闭告警</AttentionEmpty>
              )}
            </div>

            <div className="ov-attn-group">
              <div className="ov-attn-head">
                <span className="ov-attn-head-title">
                  <i className="ov-attn-head-dot failed" aria-hidden="true" />
                  失败任务
                </span>
                <span className="ov-attn-badge">
                  {failedError || failedTotal === null ? "—" : failedTotal}
                </span>
              </div>
              {failedError ? (
                <AttentionEmpty error>{failedError}</AttentionEmpty>
              ) : failedTasks.length ? (
                failedTasks.map((task) => {
                  const title = task.name || task.taskId;
                  return (
                    <div
                      key={`${task.domain}-${task.taskId}`}
                      className="ov-attn-row"
                      role="button"
                      tabIndex={0}
                      title={`${DOMAIN_LABEL[task.domain] ?? task.domain} · ${task.datasourceName || "—"} · ${title}`}
                      onClick={() => openTask(task)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          openTask(task);
                        }
                      }}
                    >
                      <i className="ov-attn-dot failed" aria-hidden="true" />
                      <span className="ov-attn-title">{title}</span>
                      <span className="ov-attn-side">{shortTime(task.createdAt)}</span>
                    </div>
                  );
                })
              ) : (
                <AttentionEmpty>暂无失败任务</AttentionEmpty>
              )}
            </div>
          </div>
        </article>

        <article className="ov-chart-card ov-span-4">
          <h3>资产与任务结构</h3>
          <div className="ov-dist">
            <DistributionRow
              label="数据源"
              segments={dsByType}
              emptyText="暂无数据源配置"
            />
            <DistributionRow
              label="原库改写任务"
              segments={rewriteStatus}
              emptyText="暂无改写任务"
            />
            <DistributionRow
              label="结构迁移任务"
              segments={deploymentStatus}
              emptyText="暂无结构迁移任务"
            />
          </div>
        </article>

        <article className="ov-chart-card ov-span-4">
          <h3>平台任务健康画像</h3>
          <RadarHealthChart axes={healthAxes} note={radarNote} />
        </article>

        <article className="ov-chart-card ov-span-4">
          <h3>原库改写批量任务成功 / 失败量</h3>
          <HBarCompareChart data={rewriteBatches} emptyText="暂无改写批量任务" height={200} />
        </article>

        <article className="ov-chart-card ov-span-6">
          <h3>巡检报告节点分布</h3>
          <DonutBreakdown
            data={inspectionNodes}
            centerLabel="巡检报告"
            emptyText="暂无巡检报告数据"
          />
        </article>

        <article className="ov-chart-card ov-span-6">
          <h3>告警事件节点分布</h3>
          <DonutBreakdown
            data={alertNodes}
            centerLabel="告警事件"
            emptyText="暂无告警事件数据"
          />
        </article>

        <article className="ov-chart-card ov-span-6">
          <h3>结构迁移任务状态构成</h3>
          <DonutBreakdown
            data={migrationStatus}
            centerLabel="结构迁移任务"
            emptyText="暂无结构迁移任务数据"
          />
        </article>

        <article className="ov-chart-card ov-span-6">
          <h3>原库改写任务状态构成</h3>
          <DonutBreakdown
            data={rewriteStatus}
            centerLabel="改写任务"
            emptyText="暂无原库改写任务"
          />
        </article>

        <article className="ov-chart-card ov-span-12 ov-health-card">
          <h3>按数据源健康表</h3>
          {health.length ? (
            <div className="ov-health-wrap">
              <table className="ov-table ov-health-table">
                <thead>
                  <tr>
                    <th>数据源</th>
                    <th>类型</th>
                    <th>连接状态</th>
                    <th>最新巡检分</th>
                    <th>未关闭告警</th>
                    <th>改写成功 / 失败</th>
                  </tr>
                </thead>
                <tbody>
                  {health.map((row) => (
                    <tr key={row.datasourceId}>
                      <td className="ov-health-name" title={row.datasourceName}>
                        {row.datasourceName}
                      </td>
                      <td>{databaseNames[row.type] ?? row.type}</td>
                      <td>
                        <ConnectionState
                          status={row.connectionStatus}
                          at={row.lastTestAt}
                          reason={row.lastTestMessage}
                        />
                      </td>
                      <td>
                        {row.healthScore == null ? (
                          "—"
                        ) : (
                          <div className="ov-health-col">
                            <span className="ov-health-score">{row.healthScore}</span>
                            <small>
                              严重 {row.severeCount ?? "—"} · 覆盖{" "}
                              {row.coverage == null ? "—" : `${row.coverage}%`}
                            </small>
                          </div>
                        )}
                      </td>
                      <td>
                        {row.openAlerts > 0 ? (
                          <span className="ov-health-bad">{row.openAlerts}</span>
                        ) : (
                          row.openAlerts
                        )}
                      </td>
                      <td>
                        <span className="ov-health-ok">{row.rewriteSucceeded}</span>
                        <span className="ov-health-sep">/</span>
                        <span className={row.rewriteFailed > 0 ? "ov-health-bad" : ""}>
                          {row.rewriteFailed}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="ov-chart-empty">暂无数据源</div>
          )}
        </article>
      </div>
    </>
  );
}
