/**
 * 迁移任务 API 客户端（生产级优化 PR-02）。
 *
 * 只封装 `/api/v1/sync` 新任务契约，不把请求体拼装散落在组件里：字段名必须与后端
 * `MigrationTaskDraft` 一一对应，否则保存成功后回显会丢字段。
 */
import { request } from "./api.ts";

export type MigrationMode = "FULL" | "CONDITION_INCREMENTAL" | "CDC";
export type TargetAction =
  | "CREATE_NEW"
  | "MATCH_EXISTING"
  | "OVERWRITE_RECREATE"
  | "SKIP"
  | "SKIP_EXISTING"
  | "DROP_RECREATE";
export type WriteMode = "INSERT" | "UPSERT";

export interface ColumnMapping {
  sourceColumn: string;
  targetColumn: string;
  targetType: string;
  converter: string;
  ignored: boolean;
  key: boolean;
}

export const isManualMapping = (t: TableMapping) =>
  t.mappingOrigin === "MANUAL" ||
  (!t.mappingOrigin &&
    (t.columns.length > 0 || t.targetAction === "MATCH_EXISTING"));

export interface IncrementalCondition {
  field: string;
  operator: ">" | ">=";
  value: string;
  upperValue?: string; // legacy drafts only
  /**
   * 回滚范围。`field` 为空 = 跟随增量字段映射到的目标列（默认口径）；
   * 非空 = 用户显式指定目标端的另一个数值/时间列作为删除边界。
   * `operator` 为空 = 沿用源条件操作符；非空则单独指定（如源 `id >= 100`
   * 取数、回滚按 `etl_time > x` 只删本轮写入的行）。
   */
  rollback?: {
    enabled: boolean;
    value?: string | null;
    field?: string | null;
    operator?: ">" | ">=" | null;
  };
  timezone?: string;
}
export function conditionLabel(c?: IncrementalCondition): string {
  return c ? `${c.field} ${c.operator} ${c.value}` : "未配置";
}

export interface TableMapping {
  groupId?: string;
  condition?: IncrementalCondition;
  cdc?: CdcTableOptions;
  mappingOrigin?: "SCOPE" | "MANUAL";
  sourceTable: string;
  targetTable: string;
  targetAction: TargetAction;
  writeMode: WriteMode;
  columns: ColumnMapping[];
}

export interface RuntimeOptions {
  splits: number;
  concurrency: number;
  batchRows: number;
  incrementalMode?: string | null;
  cursorColumns?: string[] | null;
  operator?: string | null;
  startTime?: string | null;
  timezone?: string | null;
  cdcStart?: string | null;
}

export interface CdcOptions {
  startMode: string;
  checkpointIntervalMs?: number;
  checkpointTimeoutMs?: number;
  snapshotSplitSize?: number;
  snapshotFetchSize?: number;
  flushIntervalMs?: number;
  heartbeatIntervalMs?: number;
  sourceExactlyOnce?: boolean;
  slotName?: string;
  publicationName?: string;
  serverId?: string;
  miningFetchSize?: number;
  heapMb?: number;
  baselineConfirmed?: boolean;
  schemaChangePolicy?: "STOP";
  replicaIdentityFull?: boolean;
  oracleCdbService?: string;
  oraclePdbName?: string;
}

export interface CdcTableOptions {
  keyColumns?: string[];
  snapshotSplitColumn?: string;
  captureInstance?: string;
  replicaIdentity?: "DEFAULT" | "FULL" | "INDEX";
  supplementalLogging?: "DEFAULT" | "KEY" | "ALL";
}

export type ScopeKind = "SELECTED" | "SCHEMAS" | "DATABASE";
/** CUSTOM 仅用于读取历史草稿，新建任务只有 SINGLE / AUTO。 */
export type StrategyKind = "SINGLE" | "AUTO" | "CUSTOM";

export interface MigrationScope {
  selectionId?: string | null;
  kind: ScopeKind;
  namespaces: string[];
  includeTables: string[];
  excludeTables: string[];
}

export interface MigrationStrategy {
  kind: StrategyKind;
  shardColumn: string | null;
  splitSizeRows: number | null;
  splitSizeBytes: number | null;
  maxSplits: number;
  partitionMode: string | null;
}

export interface MigrationTarget {
  schema: string;
  schemaMapping: Record<string, string>;
  createSchema: boolean;
  defaultAction: TargetAction;
}

export interface MigrationTaskConfig {
  name: string;
  description: string;
  mode: MigrationMode;
  sourceDatasourceId: string;
  sourceRevision: number | null;
  targetDatasourceId: string;
  targetRevision: number | null;
  tables: TableMapping[];
  runtime: RuntimeOptions;
  cdc: CdcOptions | null;
  mapping: {
    ruleSetId: string;
    ruleSetRevision: number | null;
    fields: { table: string; column: string; role: string }[];
  } | null;
  scope?: MigrationScope | null;
  strategy?: MigrationStrategy | null;
  target?: MigrationTarget | null;
  /**
   * 高级异构对象映射的人工产物（全量模式）。
   *
   * <p>与 `tables` 严格隔离：`tables` 是「要迁移哪些对象」，
   * 这里是「这些对象怎么落到目标表、字段怎么对应」。执行期作为人工优先映射应用。
   */
  canvasMappings?: {
    sourceTable: string;
    targetTable: string;
    columns: ColumnMapping[];
  }[];
}

export interface Finding {
  code: string;
  severity: string;
  message: string;
  field?: string | null;
}

export interface ExecutionSummary {
  executionId: string;
  taskId: string;
  taskRevision: number;
  executionOrdinal: number;
  engineTaskId: string;
  configHash: string;
  status: string;
  engineType: string;
  attempt: number;
  resultCode: string | null;
  resultMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface TaskDetail {
  taskId: string;
  executionPlan?: {
    status: string;
    planId?: string;
    planHash?: string;
    findings?: Finding[];
    preparedAt?: string;
  };
  name: string;
  description: string | null;
  mode: MigrationMode;
  sourceDatasourceId: string;
  targetDatasourceId: string;
  revision: number;
  configStatus: string;
  executionCount: number;
  activeExecutionId: string | null;
  reconciliationPending: boolean;
  legacy: boolean;
  readOnly: boolean;
  createdAt: string;
  lastSavedAt: string;
  config: MigrationTaskConfig | null;
  latestExecution: ExecutionSummary | null;
  status: string;
  editable: boolean;
  allowedActions: string[];
  blockedActions: { action: string; code: string; message: string }[];
  lastPrecheck: Record<string, unknown> | null;
  tableResults: Record<string, unknown>[];
  events: Record<string, unknown>[];
}

export interface TaskPage {
  items: TaskDetail[];
  total: number;
  page: number;
  pageSize: number;
}

export interface PrecheckResult {
  taskId: string;
  taskRevision: number;
  precheckId: string;
  status: string;
  executable: boolean;
  confirmationRequired: boolean;
  confirmationToken: string | null;
  findings: Finding[];
  targetActions: {
    sourceTable: string;
    targetTable: string;
    targetAction: string;
    writeMode: string;
  }[];
  expiresAt: string;
}

export interface ExecuteResult {
  taskId: string;
  executionId: string;
  status: string;
  revision: number;
  executionOrdinal: number;
  planId: string;
  engineTaskId: string;
}

export interface SchemaObject {
  schema: string;
  name: string;
  type: string;
}

export interface ObjectColumn {
  name: string;
  type: string;
  size?: number;
  nullable?: boolean;
}

const key = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `key-${Date.now()}-${Math.random().toString(16).slice(2)}`;

export function listTasks(input: {
  page: number;
  pageSize: number;
  keyword?: string;
  status?: string;
  /** 任务类型：FULL / CONDITION_INCREMENTAL / CDC；空表示全部。 */
  mode?: string;
}): Promise<TaskPage> {
  const params = new URLSearchParams({
    page: String(input.page),
    pageSize: String(input.pageSize),
  });
  if (input.keyword?.trim()) params.set("keyword", input.keyword.trim());
  if (input.status) params.set("status", input.status);
  if (input.mode) params.set("mode", input.mode);
  return request<TaskPage>(`/sync/tasks?${params.toString()}`).then((r) => {
    if (!Array.isArray(r.items)) throw new Error("任务列表响应不完整，请重试");
    return r;
  });
}

export const getTask = (id: string) =>
  request<TaskDetail>(`/sync/tasks/${encodeURIComponent(id)}`);

export const createTask = (config: MigrationTaskConfig) =>
  request<TaskDetail>("/sync/tasks", "POST", config, key(), 120_000);

export const saveTask = (
  id: string,
  expectedRevision: number,
  config: MigrationTaskConfig,
) =>
  request<TaskDetail>(
    `/sync/tasks/${encodeURIComponent(id)}`,
    "PUT",
    { expectedRevision, config },
    key(),
    120_000,
  );

export const precheckTask = (id: string, expectedRevision: number) =>
  request<PrecheckResult>(
    `/sync/tasks/${encodeURIComponent(id)}/precheck`,
    "POST",
    { expectedRevision },
    key(),
    10 * 60_000,
  );

export const latestPrecheck = (id: string) =>
  request<Record<string, unknown>>(
    `/sync/tasks/${encodeURIComponent(id)}/precheck`,
  );

export const executeTask = (
  id: string,
  expectedRevision: number,
  precheckId: string,
  confirmationToken?: string | null,
) =>
  request<ExecuteResult>(
    `/sync/tasks/${encodeURIComponent(id)}/execute`,
    "POST",
    {
      expectedRevision,
      precheckId,
      confirmationToken: confirmationToken ?? null,
    },
    key(),
    30 * 60_000,
  );

/**
 * 按「预编译计划」语义提交执行。
 *
 * <p>`planHash` 可以缺席：保存路径已不再编译计划，绝大多数任务都没有预制计划。
 * 此时后端 `execute` 会捕获 `PLAN_REQUIRED`，用同一份配置现场冻结一次并落库，
 * 与预检走完全相同的编译链路。带上哈希则复用已有计划，省掉一次编译。
 */
export const executePreparedTask = (
  id: string,
  expectedRevision: number,
  planHash?: string | null,
) =>
  request<ExecuteResult>(
    `/sync/tasks/${encodeURIComponent(id)}/execute`,
    "POST",
    {
      expectedRevision,
      usePreparedPlan: true,
      confirmed: true,
      planHash: planHash ?? null,
    },
    key(),
    // 现编译要读两端元数据并编译映射，大范围任务远超默认 65s。
    15 * 60_000,
  );

export const cloneTask = (id: string) =>
  request<TaskDetail>(
    `/sync/tasks/${encodeURIComponent(id)}/clone`,
    "POST",
    {},
    key(),
  );

export const deleteTask = (id: string) =>
  request<{ taskId: string; deleted: boolean }>(
    `/sync/tasks/${encodeURIComponent(id)}`,
    "DELETE",
  );

export const listExecutions = (id: string) =>
  request<{ items: ExecutionSummary[] }>(
    `/sync/tasks/${encodeURIComponent(id)}/executions`,
  ).then((result) => result.items ?? []);

export const getExecution = (id: string, executionId: string) =>
  request<Record<string, unknown>>(
    `/sync/tasks/${encodeURIComponent(id)}/executions/${encodeURIComponent(executionId)}`,
  );

export const getExecutionReport = (id: string, executionId: string) =>
  request<Record<string, unknown>>(
    `/sync/tasks/${encodeURIComponent(id)}/executions/${encodeURIComponent(executionId)}/report`,
  );

export const cancelExecution = (id: string, executionId: string) =>
  request<{ executionId: string; status: string }>(
    `/sync/tasks/${encodeURIComponent(id)}/executions/${encodeURIComponent(executionId)}/cancel`,
    "POST",
    {},
    key(),
  );

export const retryFailedTables = (id: string, executionId: string) =>
  request<ExecuteResult>(
    `/sync/tasks/${encodeURIComponent(id)}/executions/${encodeURIComponent(executionId)}/retry-failed`,
    "POST",
    {},
    key(),
  );

export function listSchemas(datasourceId: string): Promise<string[]> {
  return request<string[] | { items?: string[] }>(
    `/datasources/${encodeURIComponent(datasourceId)}/schemas`,
  ).then((value) => (Array.isArray(value) ? value : (value.items ?? [])));
}

/**
 * 同步页概览卡（GET /sync/summary）。
 *
 * host 为跨平台运行环境指标（macOS/Linux/Windows 同口径，HotSpot MXBean 采集）；
 * 平台不支持的指标为 null，界面显示「—」，后端不返回占位数值。
 */
export interface SyncHostInfo {
  osName: string | null;
  osVersion: string | null;
  osArch: string | null;
  cpuCores: number | null;
  cpuLoad: number | null;
  processCpuLoad: number | null;
  memTotalBytes: number | null;
  /** 操作系统字面空闲内存；不等于可用内存。 */
  memFreeBytes: number | null;
  /** 可用内存（含可回收缓存）；缺失时前端回退 memFreeBytes。 */
  memAvailableBytes: number | null;
  jvmUsedHeapBytes: number | null;
  jvmMaxHeapBytes: number | null;
}

export interface SyncTaskSummary {
  total: number;
  legacy: number;
  active: number;
  byMode: Record<string, number>;
  byStatus: Record<string, number>;
}

export interface SyncSummary {
  host: SyncHostInfo;
  tasks: SyncTaskSummary;
}

export const getSyncSummary = () => request<SyncSummary>("/sync/summary");

export function listObjects(
  datasourceId: string,
  schema: string,
  keyword = "",
): Promise<SchemaObject[]> {
  const params = new URLSearchParams({ schema, page: "0", pageSize: "50" });
  if (keyword.trim()) params.set("keyword", keyword.trim());
  return request<{ items?: SchemaObject[] }>(
    `/datasources/${encodeURIComponent(datasourceId)}/objects?${params.toString()}`,
  ).then((value) => value.items ?? []);
}

export async function objectColumns(
  datasourceId: string,
  schema: string,
  name: string,
  allowMissing = false,
): Promise<ObjectColumn[]> {
  try {
    const detail = await request<{ columns?: ObjectColumn[] }>(
      `/datasources/${encodeURIComponent(datasourceId)}/object?schema=${encodeURIComponent(
        schema,
      )}&name=${encodeURIComponent(name)}`,
    );
    return detail.columns ?? [];
  } catch (failure) {
    // 只有目标表允许“不存在”；源表元数据读不到必须暴露为错误，不能伪装成空映射。
    if (allowMissing) return [];
    throw failure;
  }
}

export function previewTargetDdl(input: {
  sourceId: string;
  targetId: string;
  tables: { sourceTable: string; targetTable: string }[];
  mode: "CREATE_IF_ABSENT" | "OVERWRITE";
}) {
  return request<Record<string, unknown>>(
    "/sync/target-ddl/preview",
    "POST",
    input,
  );
}

export interface ScopeTableItem {
  namespace: string;
  name: string;
  kind: string;
  estimatedRows: number | null;
  quality: string;
}

export interface ScopeExpansion {
  scope: ScopeKind;
  datasourceRevision: number;
  items: ScopeTableItem[];
  total: number;
  maxTables: number;
}

export function expandScope(input: {
  datasourceId: string;
  expectedRevision: number;
  scope: ScopeKind;
  namespaces: string[];
  includeTables: string[];
  excludeTables: string[];
}) {
  return request<ScopeExpansion>("/sync/scope/expand", "POST", input);
}

export function listNamespaces(datasourceId: string): Promise<string[]> {
  return request<string[]>(
    `/sync/catalog/${encodeURIComponent(datasourceId)}/namespaces`,
  );
}

export function catalogTables(
  datasourceId: string,
  namespace: string,
  search: string,
  offset: number,
  limit = 10,
) {
  const params = new URLSearchParams({
    page: String(Math.floor(offset / limit)),
    pageSize: String(limit),
  });
  if (namespace) params.set("namespace", namespace);
  if (search.trim()) params.set("keyword", search.trim());
  return request<{
    items: ScopeTableItem[];
    hasNext: boolean;
    datasourceRevision: number;
    total: number;
    page: number;
    pageSize: number;
  }>(
    `/sync/catalog/${encodeURIComponent(datasourceId)}/tables?${params.toString()}`,
  ).then((r) => ({ ...r, hasNext: (r.page + 1) * r.pageSize < r.total }));
}

export interface AnalysisColumn {
  sourceColumn: string;
  targetColumn: string;
  targetType: string;
  actualType: string | null;
  status: "OK" | "WARN" | "MISSING" | "MISMATCH";
  detail: string | null;
}

export interface TargetAnalysisItem {
  sourceTable: string;
  targetTable: string;
  targetNamespace: string;
  targetExists: boolean;
  compatible: boolean | null;
  recommendedAction: TargetAction;
  recommendedWriteMode: WriteMode;
  issues: string[];
  columns: AnalysisColumn[];
  /** 阻断级：目标库物理上无法写入该命名空间，继续只会执行失败。 */
  blocking?: boolean;
  /** 阻断时给出的正确目标表名，供界面一键修正。 */
  suggestedTargetTable?: string;
}

export interface TargetAnalysis {
  targetSchema: string | null;
  namespaces: string[];
  schemaExists: boolean;
  schemaCreateSupported: boolean;
  schemaReason: string;
  summary: {
    total: number;
    namespaceMatched: number;
    namespaceMissing: number;
  };
  items: TargetAnalysisItem[];
  page: number;
  pageSize: number;
  total: number;
  /** 是否存在阻断级问题（非法命名空间等）。 */
  blocking?: boolean;
  blockedCount?: number;
  blockingReason?: string;
}

export function analyzeTarget(input: {
  sourceDatasourceId: string;
  sourceRevision: number | null;
  targetDatasourceId: string;
  targetRevision: number | null;
  mode: MigrationMode;
  tables: { sourceTable: string; targetTable: string }[];
  targetSchema: string;
  schemaMapping: Record<string, string>;
  createSchema: boolean;
  page: number;
  pageSize: number;
}) {
  return request<TargetAnalysis>(
    "/sync/target-analysis",
    "POST",
    input,
    key(),
    120_000,
  );
}

/**
 * 选择「实时 CDC」时探测两端能力。
 *
 * <p>返回的每条 check 都自带修复命令，界面只负责渲染；不把库知识写进前端，
 * 否则新增一种数据库就要改 UI。
 */
export type CdcCheckSeverity = "BLOCKING" | "WARNING" | "INFO";

export interface CdcReadinessCheck {
  code: string;
  severity: CdcCheckSeverity;
  title: string;
  detail: string;
  currentValue?: string | null;
  expectedValue?: string | null;
  commands?: string[];
}

export interface CdcReadinessSide {
  role: "SOURCE" | "TARGET";
  datasourceId: string;
  name: string;
  dbType: string;
  databaseName: string;
  connected: boolean;
  connectError?: string | null;
  checks: CdcReadinessCheck[];
}

export interface CdcReadiness {
  checkedAt: string;
  ready: boolean;
  sides: CdcReadinessSide[];
}

export function probeCdcReadiness(input: {
  sourceDatasourceId: string;
  targetDatasourceId: string;
  tables: { sourceTable: string; targetTable: string }[];
  cdc?: CdcOptions | null;
}) {
  return request<CdcReadiness>(
    "/sync/cdc/readiness",
    "POST",
    input,
    key(),
    90_000,
  );
}
