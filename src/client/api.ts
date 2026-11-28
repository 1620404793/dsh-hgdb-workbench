export interface Datasource {
  id: string;
  name: string;
  type: string;
  host: string;
  port: number;
  databaseName: string;
  schemaName?: string;
  username: string;
  credentialRef?: string;
  password?: string;
  environment: string;
  readOnly: boolean;
  revision: number;
}
/** Aggregated real statistics served by GET /overview for the dashboard tab. */
export interface Overview {
  metrics: {
    datasourceTotal: number;
    syncTaskTotal: number;
    rewriteTaskTotal: number;
    inspectionReportTotal: number;
    alertEventTotal: number;
    alertOpenTotal: number;
    /** 已恢复事件数；与 OPEN 分开，PENDING 不计入任何总量。 */
    alertResolvedTotal: number;
  };
  datasourceByType: { type: string; count: number }[];
  syncTaskByType: { category: string; count: number }[];
  inspectionByDatasource: {
    datasourceId: string;
    datasourceName: string;
    count: number;
  }[];
  alertByDatasource: {
    datasourceId: string;
    datasourceName: string;
    count: number;
  }[];
  rewriteBatchByDatasource: {
    datasourceId: string;
    datasourceName: string;
    succeeded: number;
    failed: number;
  }[];
  /** 改写任务按状态分组（PENDING / RUNNING / SUCCEEDED / FAILED / CANCELLED…）。 */
  rewriteTaskByStatus: { status: string; count: number }[];
  /** 结构发布任务按状态分组（ddl_deployment）。 */
  deploymentByStatus: { status: string; count: number }[];
  /** 结构迁移任务按状态分组（deployment_plan 的 REWRITE_BATCH scope）；与指标卡同源。 */
  migrationTaskByStatus?: { status: string; count: number }[];
  /** 告警按级别分组（critical / warn）。 */
  alertByLevel: { level: string; count: number }[];
  /** 巡检报告按状态分组（DONE / PARTIAL / ATTENTION / FAILED），取自报告落库状态。 */
  inspectionByStatus?: { status: string; count: number }[];
  /** 告警事件按状态分组（OPEN / RESOLVED / …）；口径与告警中心一致。 */
  alertByStatus?: { status: string; count: number }[];
  /** 同步任务按有效状态分组，口径与任务动态一致。 */
  syncTaskByStatus?: { status: string; count: number }[];
  /** 数据源 × 告警级别计数；口径与 alertByLevel 一致。 */
  alertsByDatasourceLevel?: {
    datasourceId: string;
    datasourceName: string;
    level: string;
    count: number;
  }[];
  /** 按数据源健康表；没有样本的巡检字段为 null，前端显示 —。 */
  datasourceHealth?: {
    datasourceId: string;
    datasourceName: string;
    type: string;
    healthScore: number | null;
    severeCount: number | null;
    coverage: number | null;
    openAlerts: number;
    lastSyncAt: string | null;
    /** 最近一次真实连接检测：OK / FAILED / UNKNOWN（从未检测）。 */
    connectionStatus?: "OK" | "FAILED" | "UNKNOWN" | string;
    lastTestAt?: string | null;
    /** 失败原因摘要；成功或未检测为 null。 */
    lastTestMessage?: string | null;
    rewriteSucceeded: number;
    rewriteFailed: number;
  }[];
}
/** One row of GET /overview/tasks; the bucket decides which domain it came from. */
export interface OverviewTask {
  taskId: string;
  domain: "SYNC" | "REWRITE" | "DEPLOYMENT";
  name: string;
  mode: string;
  status: string;
  datasourceName: string;
  targetName: string;
  message: string;
  createdAt: string;
}
export interface OverviewTaskPage {
  items: OverviewTask[];
  total: number;
  page: number;
  pageSize: number;
}
export type OverviewTaskBucket =
  | "NOT_REWRITTEN"
  | "PENDING_MIGRATION"
  | "PENDING_SYNC"
  | "RUNNING_SYNC"
  | "FAILED";
export interface Envelope<T> {
  code: string;
  message: string;
  requestId: string;
  data: T;
  timestamp: string;
}
export interface Revision {
  engineId?: string;
  revisionId: string;
  candidateSql: string;
  sha256: string;
  status: string;
  sourceSql?: string | null;
  sourceDialect?: string;
  sourceStatus?: string;
  parentRevisionId?: string | null;
  createdAt?: string;
  targetDialect?: string;
  sourceVersion?: string;
  targetVersion?: string;
  analysisStatus?: string;
  analysis?: RewriteAnalysis;
  sourceParsed?: boolean;
  targetParsed?: boolean;
  semanticValidation?: string;
  diagnostics?: Diagnostic[];
  ruleHits?: RuleHit[];
  notes?: string[];
  dependencyOrder?: string[];
  ir?: RewriteAnalysis["ir"];
}
export interface RewriteDirection {
  sourceDialect: string;
  targetDialect: string;
  engineId: string;
  heterogeneous: boolean;
  features: string[];
  semanticValidation: string;
  executable: false;
  /**
   * 全量对象改写结论：SUPPORTED / REVIEW_REQUIRED / BLOCKED / NOT_APPLICABLE，每条带官方来源。
   *
   * <p>状态由各方向声明的处理能力推导，不按对象类型硬编码：某个方向实现了某类对象的通道，
   * 就不会被整体标成 BLOCKED。
   */
  objectCoverage?: Array<{
    kind: string;
    state: "SUPPORTED" | "REVIEW_REQUIRED" | "BLOCKED" | "NOT_APPLICABLE";
    reason: string;
    officialSource: string;
  }>;
  officialSyntaxSources?: string[];
}
export interface Diagnostic {
  code: string;
  message: string;
  line: number;
  column: number;
  start: number;
  end: number;
}
export interface RuleHit {
  ruleId: string;
  version: string;
  title: string;
  risk: string;
  validationRequired: string;
}
export interface RewriteAnalysis {
  sourceParsed: boolean;
  targetParsed: boolean;
  semanticValidation: string;
  diagnostics: Diagnostic[];
  ruleHits: RuleHit[];
  notes: string[];
  dependencyOrder: string[];
  ir?: { checks?: { item: string; status: string; message: string }[] } | null;
}
/**
 * One frozen position of a deployment plan. The backend resolves the order once (object-type stage
 * plus real dependency edges) and executes exactly these ordinals, so the review screen shows the
 * same sequence the target database will receive.
 */
export interface PlanStep {
  ordinal: number;
  kind: string;
  stage: string;
  stageLabel: string;
  schema: string;
  name: string;
  objectKey: string;
  dependsOn: string[];
  sha256?: string;
}
export interface Plan {
  planId: string;
  revisionId?: string;
  sha256: string;
  expectedVersion: number;
  status: string;
  objects: { kind: string; schema: string; name: string }[];
  /** Present for every plan created after ordering was frozen; older plans are refused at execute. */
  steps?: PlanStep[];
  notes?: string[];
}
/**
 * The single platform configuration. Retention and collection live in one
 * revisioned document, so both halves travel together: a governed instance is
 * sampled at `sampleIntervalSeconds`, alerted at `connectionThresholdPercent`,
 * and pruned according to the retention days here.
 */
export interface Retention {
  revision: number;
  rawDays: number;
  rollupDays: number;
  alertDays: number;
  inspectionDays: number;
  rewriteDays: number;
  syncLogDays: number;
  sampleIntervalSeconds: number;
  sqlSampleIntervalSeconds: number;
  connectionThresholdPercent: number;
  /** Alert rule thresholds. Every one of these is read by the evaluator on each sample. */
  lockWaitsThreshold: number;
  idleTransactionThreshold: number;
  longTransactionSeconds: number;
  deadTuplePercent: number;
  replicationLagSeconds: number;
  retentionRunAt: string;
  retentionCycleEnabled: boolean;
  retentionFailureRetry: boolean;
  /**
   * Scheduled inspection plan. Manual runs no longer exist: the scheduler inspects governed
   * instances on this cadence, one instance per tick.
   */
  inspectionScheduleEnabled?: boolean;
  inspectionIntervalMinutes?: number;
  /**
   * Allowed cadences, returned by the backend so the selects cannot drift from the validator.
   * A value the API would reject must never be offered in the UI.
   */
  sampleIntervalOptions?: number[];
  sqlSampleIntervalOptions?: number[];
  inspectionIntervalOptions?: number[];
}
/** One instance and whether the platform governs it. */
export interface ManagedInstance {
  datasourceId: string;
  name: string;
  type: string;
  environment: string;
  readOnly: boolean;
  monitorEnabled: boolean;
  inspectionEnabled: boolean;
  /** When governance last changed; 巡检 opens on the most recently inspected instance. */
  updatedAt?: string | null;
  reason: string;
}
export interface ManagedInstances {
  summary: {
    total: number;
    governed: number;
    monitored: number;
    inspected: number;
    unsupportedMonitoring: number;
  };
  items: ManagedInstance[];
  configuration: Retention;
}
export interface RetentionDryRun {
  configRevision: number;
  /** Per-table cut-offs; the preview and the real purge share one calculation. */
  monitorCutoff: string;
  alertCutoff: string;
  inspectionCutoff: string;
  rollupCutoff: string;
  rawDays: number;
  alertDays: number;
  inspectionDays: number;
  rollupDays: number;
  runAt: string;
  cycleEnabled: boolean;
  nextRunAt: string;
  monitorSamples: number;
  alertEvents: number;
  inspectionReports: number;
  governedInstances: number;
  /** Every class the real purge removes is previewed here; an unlisted class would be a silent delete. */
  monitorRollups?: number;
  sqlSnapshots?: number;
  stalePendingAlerts?: number;
  exportArtifacts?: number;
  syncSamples?: number;
  syncAttempts?: number;
  rewriteCutoff?: string;
  syncCutoff?: string;
  /** True because the configured policy really deletes; the dry-run itself still deletes nothing. */
  deletionEnabled: boolean;
  status: string;
  /**
   * Cleanup health. An empty preview means either "nothing expired" or "the last run failed"; only this
   * tells them apart.
   */
  cleanup?: {
    cycleEnabled: boolean;
    lastSuccessfulDay?: string | null;
    consecutiveFailures: number;
    lastFailure?: string | null;
    retryEnabled: boolean;
    nextRetryAt?: string | null;
    state: "HEALTHY" | "RETRYING" | "DISABLED";
  };
  protectedClasses: string[];
  /** Preview only: states what the real purge would remove. Empty for a purge response. */
  message?: string;
}
/** Outcome of an actual purge: the rows removed per table. */
export interface RetentionPurge {
  status: string;
  monitorSamples: number;
  alertEvents: number;
  inspectionReports: number;
  totalDeleted: number;
  monitorCutoff: string;
  monitorRollups?: number;
  sqlSnapshots?: number;
  stalePendingAlerts?: number;
  exportArtifacts?: number;
  syncSamples?: number;
  syncAttempts?: number;
}
/**
 * One Agent preset as the Agent tab renders it.
 *
 * `headline` is what a collapsed card shows; `groups` is the full capability
 * list behind the expand action. Neither contains tool names, parameters or
 * tool counts — the tab speaks in business capabilities only.
 */
export interface AgentCapabilityGroup {
  title: string;
  items: string[];
}
export interface Agent {
  id: string;
  name: string;
  description?: string;
  headline: string[];
  groups: AgentCapabilityGroup[];
  /** Items across every group; shown as "共 N 项" without exposing tool counts. */
  capabilityCount: number;
  limits: string[];
  availability: string;
}
export type Row = Record<string, unknown>;

/**
 * A rejected business call. The stable backend error code is kept so a view can
 * react to a specific rule (for example a duplicate datasource) without matching
 * on the human-readable message.
 */
export class ApiError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.code = code;
  }
}

/**
 * 幂等键生成器，在任何运行环境都能返回合法值。
 *
 * <p>{@code crypto.randomUUID()} 只在安全上下文（HTTPS 或 localhost）里存在。
 * 用局域网 IP、容器映射端口或 HTTP 打开工作台时这个方法是 {@code undefined}，
 * 直接调用会在点击按钮的瞬间抛 "crypto.randomUUID is not a function"——
 * 表现是改写、执行这类动作完全点不动，且错误跟业务毫无关系。
 *
 * <p>降级值沿用后端 {@code Idempotency-Key} 的字符集约束（{@code [A-Za-z0-9_-]{8,128}}），
 * 保证校验不会因为换了生成方式而被拒。随机性来自 {@code Math.random} 与时间戳，
 * 对「同一次点击不重复提交」这个用途足够——它只需要在单机单用户的短窗口内不撞。
 */
export function requestKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function")
    return crypto.randomUUID();
  return `key-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Calls the authenticated DSH Host; Java credentials never reach the browser. */
export async function request<T>(
  path: string,
  method = "GET",
  body?: unknown,
  key?: string,
  timeoutMs = 65_000,
): Promise<T> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  if (payload && new TextEncoder().encode(payload).length > 1_000_000)
    throw new Error("请求内容超过 1 MB，请分批处理脚本");
  const response = await fetch("/hgdb/api/v1" + path, {
    method,
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      "X-HGDB-Request": "1",
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    body: payload,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status === 401)
    throw new ApiError("AUTH_REQUIRED", "登录已失效，请使用启动终端中的本地登录链接重新打开工作台");
  if (!response.headers.get("Content-Type")?.includes("application/json"))
    throw new ApiError(
      response.status === 403 ? "NO_PERMISSION" : "BAD_RESPONSE",
      response.status === 403
        ? "请求来源或权限校验失败"
        : "服务返回异常，请检查本地服务状态",
    );
  const envelope: Envelope<T> = await response.json();
  if (!response.ok || envelope.code !== "OK")
    throw new ApiError(
      envelope.code || "REQUEST_FAILED",
      envelope.message || "服务请求失败",
    );
  return envelope.data;
}

/**
 * 同步任务：后端 GET /sync/tasks、GET /sync/tasks/{id} 的真实形状。
 *
 * 字段名与后端 record 一一对应（snake_case 的子表字段照抄后端查询列名），
 * 不在这里做驼峰转换：界面要展示的就是后端实际给出的字段，转换层只会让
 * 「显示为空」和「后端没这个字段」难以区分。
 */
export interface SyncJob {
  id: string;
  kind: string;
  job_group: string;
  status: string;
  read_rows: number;
  write_rows: number;
  error_code: string | null;
  started_at: string | null;
  finished_at: string | null;
}

export interface SyncTableResult {
  table_id: string;
  source_name: string;
  target_name: string;
  status: string;
  read_rows: number | null;
  commit_ack_rows: number | null;
  total_rows: number | null;
  quality: string;
  error_code: string | null;
  updated_at: string;
}

export interface SyncEvent {
  id: string;
  event_type: string;
  status: string;
  detail_json: string;
  created_at: string;
}

export interface SyncVerification {
  split_id: string;
  metric: string;
  expected_value: string;
  actual_value: string;
  status: string;
  evidence_hash: string;
  created_at: string;
}

export interface SyncTask {
  taskId: string;
  planId: string;
  planHash: string;
  status: string;
  phase: string;
  attemptId: string | null;
  jobId: string | null;
  lastObservedAt: string | null;
  pausedAt: string | null;
  resumedAt: string | null;
  pauseRequested: number;
  revision: number;
  attempt: number;
  resultCode: string;
  resultMessage: string;
  createdAt: string;
  updatedAt: string;
  allowedActions: string[];
  blockedActions: { action: string; code: string; message: string }[];
  splits: unknown[];
  jobs?: SyncJob[];
  tableResults?: SyncTableResult[];
  verifications?: SyncVerification[];
  events?: SyncEvent[];
}

export interface SyncTaskPage {
  items: SyncTask[];
  total: number;
  page: number;
  pageSize: number;
}

/** 冻结计划：GET /sync/plans/{id} 的 plan 体，界面用来显示端点与对象清单。 */
export interface SyncPlanBody {
  schemaVersion: string;
  mode: string;
  source: { id: string; name: string; type: string; databaseName: string };
  target: { id: string; name: string; type: string; databaseName: string };
  objects: { source: string; target: string }[];
  runtime?: Record<string, unknown>;
}
