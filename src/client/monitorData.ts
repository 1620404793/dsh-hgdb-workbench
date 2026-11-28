/**
 * Adapters between the raw monitor sample payload and the shapes the monitor view draws.
 *
 * <p>Every adapter here has the same obligation: when a metric is absent it must say <em>why</em>, and it
 * must never substitute 0. The backend already distinguishes the cases — a missing extension, a counter
 * without a baseline, an unsupported view — and this layer preserves that distinction all the way to the
 * panel, so the page can print "需安装扩展" instead of drawing a flat line at zero that reads as "idle".
 */

export type MetricState =
  /** A real measurement is present. */
  | { kind: "value"; value: number; series: number[] }
  /** No measurement yet; a baseline is required before a rate exists. */
  | { kind: "baseline" }
  /** pg_stat_statements is not installed, so this metric cannot exist at all. */
  | { kind: "extension-missing" }
  /** The server version does not expose the view/function this needs. */
  | { kind: "unsupported"; reason?: string }
  /** A collector (e.g. host metrics over SSH) has not been configured. */
  | { kind: "unconfigured"; reason?: string }
  /** The collector is configured but failed. */
  | { kind: "failed"; reason?: string }
  /** The view exists but the statement was rejected — a broken query, not an empty result. */
  | { kind: "query-failed"; reason?: string }
  /** Measured, but nothing to report (e.g. no downstream standby). */
  | { kind: "empty"; reason?: string };

/** Human-readable label for a state, used by every panel's empty placeholder. */
export function stateLabel(state: MetricState): string {
  switch (state.kind) {
    case "baseline":
      return "需两次采样建立基线";
    case "extension-missing":
      return "需安装 pg_stat_statements 扩展";
    case "unsupported":
      return state.reason ?? "当前数据库版本不支持该指标";
    case "unconfigured":
      return state.reason ?? "未配置采集器";
    case "failed":
      return state.reason ?? "采集失败";
    case "query-failed":
      return state.reason ?? "采集查询失败";
    case "empty":
      return state.reason ?? "暂无数据";
    default:
      return "";
  }
}

/** A single stored sample, as the API returns it inside `payload`. */
export interface Sample {
  datasourceId?: string;
  sampleTime?: string;
  quality?: string;
  message?: string;
  connections?: number | null;
  maxConnections?: number | null;
  connectionUsagePercent?: number | null;
  tps?: number | null;
  tpsStatus?: string;
  rollbackTps?: number | null;
  rollbackTpsStatus?: string;
  lockWaits?: number | null;
  activeSessions?: number | null;
  idleSessions?: number | null;
  idleInTransaction?: number | null;
  longestTxSeconds?: number | null;
  databaseBytes?: number | null;
  cacheHitRatio?: number | null;
  walBytesPerSecond?: number | null;
  walBytesPerSecondStatus?: string;
  tempBytesPerSecond?: number | null;
  tempBytesPerSecondStatus?: string;
  cacheHitRate?: number | null;
  cacheHitRateStatus?: string;
  archiveMode?: string | null;
  archivedCount?: number | null;
  archiveFailures?: number | null;
  lastArchiveFailure?: string | null;
  slowSql?: string;
  topSql?: TopSql[] | null;
  sqlMeanMs?: number | null;
  sqlMeanMsStatus?: string;
  /** Why the SQL warehouse could not be read; present only when it failed. */
  sqlMessage?: string;
  /** When the warehouse was actually read, which can predate sampleTime at a slower SQL cadence. */
  sqlSampleTime?: string;
  sqlP95Ms?: number | null;
  sqlP95MsStatus?: string;
  lockChains?: LockChain[] | null;
  lockChainsStatus?: string;
  waitEvents?: WaitEvent[];
  /** Present only when the wait-event query itself failed; an empty list is a measured zero. */
  waitEventsStatus?: string;
  replication?: Replication[];
  replicationSlots?: ReplicationSlot[] | null;
  replicationSlotsStatus?: string;
  deadTupleTop?: DeadTuple[];
  /** Most recently maintained tables (manual/auto vacuum & analyze); absent on legacy samples. */
  maintenanceRecent?: MaintenanceRecord[] | null;
  /** Top tables by total relation size; carried in every sample so size-change history is derivable. */
  objectSizes?: ObjectSize[];
  userTables?: number | null;
  neverVacuumed?: number | null;
  neverAnalyzed?: number | null;
  xidAge?: number | null;
  xidMaxAge?: number | null;
  xidBudgetRatio?: number | null;
  hostMetrics?: string;
  hostMessage?: string;
  cpuUsagePercent?: number | null;
  cpuCount?: number | null;
  memoryUsagePercent?: number | null;
  swapUsagePercent?: number | null;
  memoryUsedBytes?: number | null;
  memoryTotalBytes?: number | null;
  loadAverage1m?: number | null;
  loadAverage5m?: number | null;
  loadAverage15m?: number | null;
  /** Fullest real filesystem on the host, as reported by the host collector. */
  fsUsagePercent?: number | null;
  fsMount?: string | null;
  fsTotalBytes?: number | null;
  fsAvailableBytes?: number | null;
  hostUptimeSeconds?: number | null;
  /**
   * Disk throughput from /proc/diskstats, aggregated over whole physical devices.
   * Produced only once two probes exist, so the first sample for an instance has
   * diskDeviceCount but no rate.
   */
  diskReadBytesPerSecond?: number | null;
  diskWriteBytesPerSecond?: number | null;
  diskReadIops?: number | null;
  diskWriteIops?: number | null;
  diskUtilPercent?: number | null;
  diskDeviceCount?: number | null;
  /** Total process count on the host; absent when ps could not run. */
  processCount?: number | null;
  /** Top processes by CPU, at most six; empty or absent when ps returned nothing. */
  topProcesses?: HostProcess[] | null;
  /** Where the WAL rate came from: pg_stat_wal (PG14+) or pg_current_wal_lsn (PG10–13). */
  walSource?: string | null;
  capabilities?: Record<string, string | number | null>;
}

/** One row of the host process list, ordered by CPU at collection time. */
export interface HostProcess {
  pid: number;
  name: string;
  /** Process-lifetime average from ps, not an instantaneous sample. */
  cpuPercent: number;
  memPercent: number;
  rssBytes: number;
}

export interface TopSql {
  queryId?: string;
  calls?: number;
  totalMs?: number;
  meanMs?: number;
  rows?: number;
  queryHead?: string;
}

export interface LockChain {
  pid?: number;
  user?: string;
  state?: string;
  waitSeconds?: number;
  blockedBy?: number[];
  queryHead?: string;
}

export interface WaitEvent {
  type?: string;
  event?: string;
  sessions?: number;
}

export interface Replication {
  application?: string;
  state?: string;
  syncState?: string;
  clientAddr?: string;
  lagBytes?: number;
  lagSeconds?: number;
}

export interface ReplicationSlot {
  name?: string;
  active?: boolean;
  /**
   * Retained WAL in bytes. `null` means the server cannot compute it — which for an invalidated slot
   * is the actual answer, not zero. Render it as unavailable rather than 0.
   */
  retainedBytes?: number | null;
  /** Server-reported slot state: `reserved` / `extended` / `unreserved` / `lost` (PG13+). */
  walStatus?: string | null;
  /** True when wal_status is `lost`: the WAL is already gone and the consumer cannot resume. */
  invalidated?: boolean;
}

export interface DeadTuple {
  object?: string;
  deadTuples?: number;
  liveTuples?: number;
  deadRatio?: number;
}

export interface ObjectSize {
  object?: string;
  bytes?: number;
}

/**
 * One recently maintained table, sampled from pg_stat_user_tables.
 *
 * <p>`kind` is the maintenance that ran last (VACUUM or ANALYZE), `auto` says whether that last run was
 * autovacuum/autoanalyze, and `at` is that run's ISO timestamp. A table whose four timestamps are all
 * null is not listed — the never-maintained counters already carry that story.
 */
export interface MaintenanceRecord {
  object?: string;
  kind?: "VACUUM" | "ANALYZE";
  auto?: boolean;
  at?: string | null;
}

/** Hourly rollup row, used for ranges longer than the raw sample window. */
export interface Rollup {
  bucket: string;
  samples: number;
  validSamples: number;
  metrics: Record<string, number>;
}

/**
 * One AAS bucket: the mean number of active sessions per wait category.
 *
 * <p>`rounds` is the denominator the server actually averaged over, not the bucket width. A bucket with
 * fewer rounds than expected is real data with less evidence — not a value to be scaled.
 */
export interface AasBucket {
  bucket: string;
  rounds: number;
  aas: number;
  idleInTx: number | null;
  cpu: number;
  lock: number;
  io: number;
  mem: number;
  client: number;
  ipc: number;
  timeout: number;
  extension: number;
  other: number;
}

/**
 * AAS window response.
 *
 * <p>`status` distinguishes "nothing was sampled" from "samples exist but predate the wait breakdown":
 * the two need different placeholder text, and the second one is fixable by taking one more sample.
 */
export interface AasSeries {
  datasourceId: string;
  windowStart: string;
  windowEnd: string;
  bucketSeconds: number;
  source: "RAW" | "ROLLUP" | string;
  usableSamples: number;
  legacySamples: number;
  legacyBuckets?: number;
  series: AasBucket[];
  peak: { bucket: string; aas: number } | null;
  status: "OK" | "NO_DATA" | "NO_CLASSIFIED_SAMPLES" | string;
}

/** Numeric series from a list of samples, skipping points where the metric was not measured. */
export function series(samples: Sample[], key: keyof Sample): number[] {
  const out: number[] = [];
  for (const s of samples) {
    const v = s[key];
    // A null is a gap, not a zero: dropping it keeps the chart from implying a measurement happened.
    if (typeof v === "number" && Number.isFinite(v)) out.push(v);
  }
  return out;
}

/**
 * Resolves one metric into a state the panel can render.
 *
 * <p>The order of checks mirrors the backend: an explicit extension/unsupported marker wins over a null
 * value, because "cannot exist" and "not measured yet" deserve different words on screen.
 */
export function metric(
  samples: Sample[],
  key: keyof Sample,
  statusKey?: keyof Sample,
): MetricState {
  const latest = samples.length ? samples[samples.length - 1] : undefined;
  const status = latest && statusKey ? String(latest[statusKey] ?? "") : "";
  if (status === "EXTENSION_MISSING") return { kind: "extension-missing" };
  if (status === "VIEW_MISSING" || status === "UNSUPPORTED_FUNCTION") return { kind: "unsupported" };
  // A rejected query is its own state: it looks exactly like "no rows" downstream, and labelling it
  // "暂无数据" is what made a broken statement read as an idle instance.
  if (status === "QUERY_FAILED" || status === "UNREADABLE")
    return { kind: "query-failed", reason: stringOf(latest?.sqlMessage) };
  const s = series(samples, key);
  if (s.length === 0) {
    if (status === "BASELINE") return { kind: "baseline" };
    // NO_DATA means the source was read and held nothing, which is a measurement, not a failure.
    if (status === "NO_DATA") return { kind: "empty", reason: "已读取统计视图，但目前没有语句样本" };
    return { kind: "empty" };
  }
  return { kind: "value", value: s[s.length - 1], series: s };
}

/** Narrows an unknown payload field to a non-empty string, or undefined. */
function stringOf(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() ? raw : undefined;
}

/** Host metric state, which has its own vocabulary because it depends on a separate collector. */
export function hostMetric(sample: Sample | undefined, key: keyof Sample): MetricState {
  if (!sample) return { kind: "unconfigured", reason: "尚未采集" };
  const status = String(sample.hostMetrics ?? "UNCONFIGURED");
  if (status === "UNCONFIGURED")
    return {
      kind: "unconfigured",
      reason: sample.hostMessage ?? "未配置主机采集器（CPU／内存／磁盘 IO 需主机侧采集）",
    };
  if (status === "FAILED") return { kind: "failed", reason: sample.hostMessage };
  const v = sample[key];
  if (typeof v !== "number" || !Number.isFinite(v)) return { kind: "empty" };
  return { kind: "value", value: v, series: [] };
}

/** Bytes to a short human string, for panel subtitles. */
export function humanBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} kB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  const gb = mb / 1024;
  if (gb < 1024) return `${gb.toFixed(2)} GB`;
  return `${(gb / 1024).toFixed(2)} TB`;
}

/** Formats a metric value for a KPI card, keeping one decimal for rates. */
export function fmtValue(state: MetricState, digits = 0): string {
  if (state.kind !== "value") return "—";
  return digits > 0 ? state.value.toFixed(digits) : Math.round(state.value).toLocaleString("zh-CN");
}

/**
 * Down-samples a series to roughly `target` points so a long range still renders a legible trend.
 *
 * <p>Picks the peak of each bucket rather than the average: a trend chart exists to show the spike that
 * caused an incident, and averaging is exactly what removes it.
 */
export function downsample(values: number[], target = 60): number[] {
  if (values.length <= target) return values;
  const bucket = values.length / target;
  const out: number[] = [];
  for (let i = 0; i < target; i++) {
    const from = Math.floor(i * bucket);
    const to = Math.min(values.length, Math.floor((i + 1) * bucket));
    let peak = values[from];
    for (let j = from; j < to; j++) if (values[j] > peak) peak = values[j];
    out.push(peak);
  }
  return out;
}

/** True when any sample in the list carries a successful reading. */
export function hasValidSample(samples: Sample[]): boolean {
  return samples.some((s) => s.quality === "VALID");
}