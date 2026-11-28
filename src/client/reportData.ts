import type { Row } from "./api.ts";

/**
 * 19-chapter inspection report model, mirroring PatrolCatalog.CHAPTERS on the backend.
 *
 * <p>This module is a pure data-adaptation layer: `toReport(row)` maps the payload produced by
 * InspectionService into a chapter view, and chapters without evidence are explicitly NO_DATA —
 * no value is ever invented. There is deliberately no sample report: a fabricated snapshot shown
 * in place of missing data is indistinguishable from real evidence once it is on screen, and the
 * numbers in it (health score, table bloat, WAL usage) read as measurements of a real instance.
 */

export type ChapterStatus = "SEVERE" | "WARNING" | "NORMAL" | "NO_DATA";

export interface Metric {
  label: string;
  value: string;
}

export interface DetailPair {
  label: string;
  value: string;
}

export interface ReportRow {
  cells: string[];
  /** Full field set shown inside the expandable per-row detail. */
  detail?: DetailPair[];
}

export interface ChapterTable {
  columns: string[];
  rows: ReportRow[];
}

/** A titled block of metric cards; 概览的「服务器资源」带采集时刻。 */
export interface MetricGroup {
  title: string;
  caption?: string;
  metrics: Metric[];
}

export interface Chapter {
  code: string;
  title: string;
  status: ChapterStatus;
  metrics: Metric[];
  /** One-line breadcrumb above the cards (实例 · 版本 · 地址 · 连接数). */
  summary?: string;
  groups?: MetricGroup[];
  table?: ChapterTable;
  /**
   * Chapters that need more than one table (WAL/VACUUM: advisor + details). `table` still holds
   * the first one so reports written before this field existed keep rendering unchanged.
   */
  tables?: ChapterTable[];
  note?: string;
  chart?: "radar" | "bar" | "donut" | "trend";
}

export interface ReportMeta {
  title: string;
  /** Display name of the inspected instance (never the raw UUID when a name is known). */
  instance: string;
  /** Datasource id, kept so the chapter trend panels can read that instance's stored samples. */
  datasourceId: string;
  generatedAt: string;
  /** ISO timestamp of the frozen snapshot; the trend window is anchored to it. */
  generatedAtIso: string;
  window: string;
  source: string;
  status: string;
  checkerVersion: string;
  scope: string;
}

export interface InspectionReport {
  meta: ReportMeta;
  score: number | null;
  scoreLabel: string;
  counts: { severe: number; warning: number; normal: number; noData: number };
  coverage: number | null;
  chapters: Chapter[];
  /** Chart inputs, derived from the chapter statuses of this same report. */
  visual: VisualData;
}

/**
 * One radar axis, scored 0-100 exactly as the backend computed it.
 *
 * <p>`value` is null when that dimension produced no evidence at all — a null axis is
 * drawn as "未采集" instead of being plotted as a zero, because a zero reads as
 * "worst possible score" for something that was simply never measured. The score is
 * NOT re-derived here: the backend owns the 100 - 20·severe - 8·warning rule, and a
 * second implementation would drift from the stored snapshot.
 */
export interface RadarDim {
  name: string;
  value: number | null;
  detail: string;
}

/** Everything the four report charts draw. */
export interface VisualData {
  radar: RadarDim[];
  radarNote: string;
  status: { label: string; value: number; color: string }[];
  /** Chapters that actually reported a problem, used by the ranked issue bars. */
  issues: { label: string; severity: "SEVERE" | "WARNING" }[];
  coverage: { collected: number; total: number; percent: number | null };
}


/**
 * Meta chapters: 综合可视化 and 健康概览 are conclusions drawn from the other chapters, not
 * measurements of their own. They carry a derived status so their own header reads correctly, but
 * they must never appear in the ranked problem list — that would count the same warning twice.
 */
const META_CODES = new Set(["VISUAL", "HEALTH_OVERVIEW"]);

export const STATUS_META: Record<
  ChapterStatus,
  { label: string; color: string }
> = {
  SEVERE: { label: "严重", color: "#E03E3E" },
  WARNING: { label: "警告", color: "#D97706" },
  NORMAL: { label: "正常", color: "#16A34A" },
  NO_DATA: { label: "本次无数据", color: "#9CA3AF" },
};

/** Full ordered catalogue — the single source of truth for chapter order. */
const CATALOG: { code: string; title: string }[] = [
  { code: "VISUAL", title: "综合可视化" },
  { code: "DB_OVERVIEW", title: "数据库概览" },
  { code: "PERF", title: "性能概况" },
  { code: "CAPACITY", title: "容量趋势" },
  { code: "SLOW_SQL", title: "慢SQL分析" },
  { code: "WAIT_EVENT", title: "等待事件" },
  { code: "LOCK", title: "锁与阻塞" },
  { code: "SESSION", title: "会话详情" },
  { code: "SEGMENT", title: "表段统计" },
  { code: "INDEX_HEALTH", title: "索引健康" },
  { code: "PARAM", title: "参数审查" },
  { code: "VACUUM", title: "VACUUM" },
  { code: "WAL", title: "WAL/Checkpoint" },
  { code: "INSTANCE_EFFICIENCY", title: "实例效率" },
  { code: "BACKUP", title: "备份/归档" },
  { code: "REPLICATION", title: "复制状态" },
  { code: "HEALTH_OVERVIEW", title: "健康概览" },
  { code: "ALERT", title: "告警摘要" },
  { code: "RISK", title: "风险项" },
];

function kv(value: unknown): string {
  if (value === undefined || value === null || value === "") return "—";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function noData(code: string, title: string, note: string): Chapter {
  return { code, title, status: "NO_DATA", metrics: [], note };
}

/**
 * The six radar dimensions and the chapters that feed each one — identical to the
 * backend catalog. Only chapters that report their OWN measurement belong here:
 * HEALTH_OVERVIEW is an aggregate of these same chapters, so counting it would
 * double-count and turn "collection was incomplete" into a config score of zero.
 */
const RADAR_GROUPS: { code: string; name: string; codes: string[] }[] = [
  { code: "performance", name: "性能", codes: ["PERF", "SLOW_SQL", "WAIT_EVENT", "INSTANCE_EFFICIENCY"] },
  { code: "config", name: "配置", codes: ["PARAM"] },
  { code: "capacity", name: "容量", codes: ["CAPACITY", "SEGMENT"] },
  { code: "security", name: "安全", codes: [] },
  { code: "availability", name: "可用性", codes: ["WAL", "BACKUP", "REPLICATION", "ALERT"] },
  { code: "stability", name: "稳定性", codes: ["LOCK", "SESSION", "INDEX_HEALTH", "VACUUM", "RISK"] },
];

/**
 * Dimension score fallback for reports stored before the backend computed scores:
 * 100 minus 20 per severe chapter and 8 per warning chapter, with uncollected
 * chapters excluded from the denominator rather than scored as zero.
 */
export function dimScore(codes: string[], statusOf: Map<string, ChapterStatus>): number | null {
  let score = 100;
  let known = 0;
  for (const code of codes) {
    const status = statusOf.get(code);
    if (!status || status === "NO_DATA") continue;
    known++;
    if (status === "SEVERE") score -= 20;
    else if (status === "WARNING") score -= 8;
  }
  return known === 0 ? null : Math.max(0, Math.min(100, score));
}

function gradeTone(value: number | null): string {
  if (value === null) return "未采集";
  if (value >= 85) return "良好";
  if (value >= 70) return "待关注";
  return "需处理";
}

/**
 * Turns chapter statuses (and, when present, the backend's own dimension scores)
 * into the numbers the four charts draw.
 */
export function toVisual(
  chapters: Chapter[],
  counts: { severe: number; warning: number; normal: number; noData: number },
  backend?: { dimensions?: Record<string, number | null>; coverage?: number | null },
): VisualData {
  const statusOf = new Map(chapters.map((c) => [c.code, c.status]));
  const radar: RadarDim[] = RADAR_GROUPS.map((group) => {
    const fromBackend = backend?.dimensions?.[group.code];
    const value =
      typeof fromBackend === "number" ? fromBackend : group.codes.length ? dimScore(group.codes, statusOf) : null;
    const known = group.codes.filter((c) => statusOf.get(c) && statusOf.get(c) !== "NO_DATA").length;
    return {
      name: group.name,
      value,
      detail:
        value === null
          ? "本次未采集"
          : group.codes.length === 0
            ? `配置观察分 · ${gradeTone(value)}`
            : `${known}/${group.codes.length} 项已采集 · ${gradeTone(value)}`,
    };
  });
  const measured = radar.filter((d) => d.value !== null);
  const average =
    measured.length === 0
      ? null
      : Math.round(measured.reduce((sum, d) => sum + (d.value ?? 0), 0) / measured.length);
  const dataChapters = counts.severe + counts.warning + counts.normal + counts.noData;
  const collected = dataChapters - counts.noData;
  return {
    radar,
    radarNote:
      measured.length === 0
        ? "本次未采集到可用于六维评估的证据，因此不绘制雷达轮廓。"
        : `${measured.length} 个维度有采样证据，平均 ${average} 分；未采集的 ${
            radar.length - measured.length
          } 个维度不参与计算，也不以 0 分占位。`,
    status: [
      { label: "严重", value: counts.severe, color: STATUS_META.SEVERE.color },
      { label: "警告", value: counts.warning, color: STATUS_META.WARNING.color },
      { label: "正常", value: counts.normal, color: STATUS_META.NORMAL.color },
      { label: "无数据", value: counts.noData, color: STATUS_META.NO_DATA.color },
    ],
    // Problems named by the chapters that reported them, not an invented breakdown.
    issues: chapters
      .filter(
        (c) =>
          !META_CODES.has(c.code) && (c.status === "SEVERE" || c.status === "WARNING"),
      )
      .map((c) => ({ label: c.title, severity: c.status as "SEVERE" | "WARNING" })),
    coverage: {
      collected,
      total: dataChapters,
      percent:
        typeof backend?.coverage === "number"
          ? backend.coverage
          : dataChapters === 0
            ? null
            : Math.round((collected / dataChapters) * 100),
    },
  };
}


interface Finding {
  check?: string;
  status?: string;
  message?: string;
}

/**
 * One chapter exactly as the backend stored it. The backend owns the probe and therefore owns the
 * verdict; this shape exists so the viewer never has to guess a status from a flat metric bag.
 */
interface ReportedChapter {
  code?: string;
  title?: string;
  status?: string;
  metrics?: { label?: string; value?: string }[];
  summary?: string;
  groups?: { title?: string; caption?: string; metrics?: { label?: string; value?: string }[] }[];
  table?: ReportedTable;
  tables?: ReportedTable[];
  note?: string;
}

interface ReportedTable {
  columns?: string[];
  rows?: Record<string, string>[];
}

function countsOf(payload: Record<string, unknown>) {
  const raw = (payload.counts ?? {}) as Record<string, unknown>;
  const num = (key: string) => {
    const value = raw[key];
    return typeof value === "number" ? value : Number(value ?? 0) || 0;
  };
  return {
    severe: num("severe"),
    warning: num("warning"),
    normal: num("normal"),
    noData: num("noData"),
  };
}

/** Normalizes a backend status so an unexpected value degrades to "no data" instead of crashing. */
function toStatus(raw: unknown): ChapterStatus {
  const value = String(raw ?? "").toUpperCase();
  return value === "SEVERE" || value === "WARNING" || value === "NORMAL" || value === "NO_DATA"
    ? (value as ChapterStatus)
    : "NO_DATA";
}

/** Chapter codes whose evidence is drawn as a time trend from the platform's own samples. */
const TREND_CHAPTERS = new Set(["PERF", "CAPACITY"]);

/**
 * Aggregate status of the 综合可视化 meta chapter: it owns no evidence of its own.
 *
 * <p>Same rule as the backend's HEALTH_OVERVIEW: any severe chapter wins, then any warning or a
 * coverage below 75%, then normal. Deriving it differently here would print 正常 on the visualisation
 * chip while 健康概览 next to it says 警告 for the same report.
 */
function visualStatus(counts: {
  severe: number;
  warning: number;
  normal: number;
  noData: number;
}): ChapterStatus {
  const total = counts.severe + counts.warning + counts.normal + counts.noData;
  const covered = counts.severe + counts.warning + counts.normal;
  if (counts.severe > 0) return "SEVERE";
  if (counts.warning > 0) return "WARNING";
  if (total > 0 && covered / total < 0.75) return "WARNING";
  // A report where every data chapter failed still has no visualisation to draw; calling it
  // 正常 because no warning was raised is exactly the silent-pass this module avoids.
  return covered > 0 ? "NORMAL" : "NO_DATA";
}

/**
 * Builds the viewer model from the chapters the backend actually reported.
 *
 * <p>Ordering follows the catalogue so the table of contents stays stable, but a chapter absent from
 * the payload is shown as NO_DATA rather than dropped: a missing chapter must look like missing
 * evidence, never like a capability that does not exist.
 *
 * <p><b>VISUAL is synthesized here, not read from the payload.</b> The backend deliberately omits it
 * (see {@code InspectionService.degradedChapters}: "VISUAL 由前端用其余章聚合绘制"). Only attaching the
 * chart when the payload happens to carry that chapter meant every real report rendered the
 * 综合可视化 section with <em>no chart node at all</em> — no radar, no distribution, no empty state,
 * just a grey chapter. The chart belongs to the aggregate, so it is attached unconditionally.
 */
function fromReportedChapters(
  row: Row,
  payload: Record<string, unknown>,
  reported: ReportedChapter[],
  counts: { severe: number; warning: number; normal: number; noData: number },
  instanceName?: string,
): InspectionReport {
  const byCode = new Map(reported.map((c) => [String(c.code ?? ""), c]));
  const chapters: Chapter[] = CATALOG.map(({ code, title }) => {
    const source = byCode.get(code);
    if (!source) {
      if (code === "VISUAL")
        return {
          code,
          title,
          status: visualStatus(counts),
          metrics: [],
          chart: "radar" as const,
          note: "本章不单独采集：雷达、状态分布与覆盖度由下方各章的真实状态聚合而成。",
        };
      return {
        code,
        title,
        status: "NO_DATA" as ChapterStatus,
        metrics: [],
        note: "本次报告未包含该章，属未采集而非正常。",
      };
    }
    const metrics = (source.metrics ?? []).map((m) => ({
      label: String(m.label ?? ""),
      value: String(m.value ?? "—"),
    }));
    // One converter for every table: `tables` (WAL/VACUUM: advisor + detail) and `table` (the
    // single-table form every other chapter uses) must not drift apart.
    const toTable = (source?: ReportedTable) =>
      source
        ? {
            columns: source.columns ?? [],
            rows: (source.rows ?? []).map((row) => ({
              cells: (source.columns ?? []).map((col) => String(row[col] ?? "—")),
              detail: Object.entries(row).map(([label, value]) => ({
                label,
                value: String(value ?? "—"),
              })),
            })),
          }
        : undefined;
    const table = toTable(source.table);
    const tables: ChapterTable[] = [];
    for (const entry of source.tables ?? []) {
      const mapped = toTable(entry);
      if (mapped) tables.push(mapped);
    }
    const asMetrics = (list?: { label?: string; value?: string }[]): Metric[] =>
      (list ?? []).map((m) => ({ label: String(m.label ?? ""), value: String(m.value ?? "—") }));
    const groups: MetricGroup[] = [];
    for (const group of source.groups ?? []) {
      if (!group || !group.title) continue;
      groups.push({
        title: group.title,
        ...(group.caption ? { caption: group.caption } : {}),
        metrics: asMetrics(group.metrics),
      });
    }
    const status = toStatus(source.status);
    return {
      code,
      title,
      status,
      metrics,
      ...(source.summary ? { summary: source.summary } : {}),
      ...(groups.length > 0 ? { groups } : {}),
      table,
      ...(tables.length > 1 ? { tables } : {}),
      note: source.note,
      // The visualization chapter keeps its figures: the charts aggregate the other chapters, which
      // are now real measurements rather than a reconstruction from one flat evidence object.
      ...(code === "VISUAL" ? { chart: "radar" as const } : {}),
      // Trend panels only make sense when the chapter has evidence: a NO_DATA chapter drawing an
      // empty axis would look like "measured zero" instead of "not measured".
      ...(TREND_CHAPTERS.has(code) && status !== "NO_DATA" ? { chart: "trend" as const } : {}),
    };
  });
  return assemble(row, payload, chapters, counts, instanceName);
}

/** Backend-computed scores, or undefined for legacy payloads that predate them. */
function backendScores(payload: Record<string, unknown>): {
  dimensions?: Record<string, number | null>;
  coverage?: number | null;
} {
  const raw = payload.dimensionScores;
  return {
    dimensions:
      raw && typeof raw === "object" ? (raw as Record<string, number | null>) : undefined,
    coverage: typeof payload.coverage === "number" ? payload.coverage : undefined,
  };
}

/** Shared tail of both paths: score, coverage and the chart inputs. */
function assemble(
  row: Row,
  payload: Record<string, unknown>,
  chapters: Chapter[],
  counts: { severe: number; warning: number; normal: number; noData: number },
  instanceName?: string,
): InspectionReport {
  const covered = chapters.length - counts.noData;
  // The backend freezes the score with the snapshot; only a legacy payload without one
  // recomputes it here, using the same 100-8·severe-3·warning-2·noData rule.
  const reported = payload.healthScore;
  const score =
    typeof reported === "number"
      ? reported
      : chapters.length
        ? Math.max(0, 100 - 8 * counts.severe - 3 * counts.warning - 2 * counts.noData)
        : null;
  const meta = (payload.evidence ?? {}) as Row;
  const backend = backendScores(payload);
  // The id is what identifies the snapshot; the name is what a reader can recognise. Keeping the id
  // in the model (not just the label) is what lets the trend panels read that instance's samples.
  const datasourceId = String(meta.datasourceId ?? row.datasource_id ?? "");
  const generatedAtIso = String(payload.generatedAt ?? row.created_at ?? "");
  const scheduled = payload.trigger === "SCHEDULED";
  return {
    meta: {
      title: "巡检报告",
      instance: instanceName || datasourceId || "未命名实例",
      datasourceId,
      generatedAt: kv(payload.generatedAt ?? row.created_at),
      generatedAtIso,
      window: "报告生成前 1 小时（趋势锚点）",
      source: scheduled ? "定时执行" : "手动执行",
      status: kv(payload.status ?? "DONE"),
      checkerVersion: kv(payload.checkerVersion),
      scope: kv(payload.scope ?? "仅基础检查。"),
    },
    score,
    scoreLabel: "总体数据库健康评分",
    counts,
    // The backend counts coverage over data chapters only (meta chapters excluded), so its
    // number and a front-end count of the 20 catalogue entries are not the same quantity.
    coverage:
      typeof backend.coverage === "number"
        ? backend.coverage
        : chapters.length
          ? Math.round((covered / chapters.length) * 100)
          : null,
    chapters,
    visual: toVisual(chapters, counts, backend),
  };
}

/**
 * Map the real InspectionService payload to the 20-chapter view. Only chapters
 * backed by the sampled evidence are filled; everything else is NO_DATA with an
 * explicit reason. This preserves the honesty contract of the real view.
 *
 * @param instanceName human-readable instance name, when the caller knows it; the raw datasource id
 *     is a UUID and reads as an internal identifier in the report header.
 */
export function toReport(row: Row, instanceName?: string): InspectionReport {
  let payload: Record<string, unknown> = {};
  try {
    payload =
      typeof row.payload === "string"
        ? JSON.parse(row.payload)
        : (row.payload as Record<string, unknown>) ?? {};
  } catch {
    payload = {};
  }
  const evidence = (payload.evidence ?? {}) as Row;
  const findings = Array.isArray(payload.findings)
    ? (payload.findings as Finding[])
    : [];
  const quality = String(evidence.quality ?? "NOT_COLLECTED");
  const valid = quality === "VALID";

  // A report produced by the current backend carries its own chapter results: real values for what
  // a live session can answer, and NO_DATA plus a reason for what it cannot. Rendering those directly
  // keeps the page and the stored evidence identical — the front end no longer re-derives a chapter
  // from a flat evidence blob, which used to lose every probe the backend had run.
  const reported = Array.isArray(payload.chapters) ? (payload.chapters as ReportedChapter[]) : [];
  if (reported.length > 0)
    return fromReportedChapters(row, payload, reported, countsOf(payload), instanceName);

  const chapters: Chapter[] = CATALOG.map(({ code, title }) => {
    switch (code) {
      case "DB_OVERVIEW":
        return {
          code,
          title,
          status: valid ? "NORMAL" : "NO_DATA",
          metrics: [
            { label: "数据源", value: kv(payload.datasourceId ?? row.datasource_id) },
            { label: "采样质量", value: quality },
            { label: "规则版本", value: kv(payload.checkerVersion) },
          ],
          note: valid
            ? "来自本次真实采样。"
            : "未获得有效证据，不能判定数据库概览。",
        };
      case "PERF": {
        if (!valid) return noData(code, title, "采样无效，无法给出性能指标。");
        const tpsValid = evidence.tpsStatus === "VALID";
        return {
          code,
          title,
          status: "NORMAL",
          metrics: [
            { label: "连接数", value: kv(evidence.connections) },
            {
              label: "TPS",
              value: tpsValid ? kv(evidence.tps) : "未建立差分基线",
            },
          ],
          note: tpsValid
            ? "连接数来自 pg_stat_database.numbackends；TPS 为累计差分。"
            : "TPS 需要至少两次有效采样建立差分基线，当前不虚构数值。",
          chart: "trend",
        };
      }
      case "CAPACITY":
        return valid
          ? {
              code,
              title,
              status: "NORMAL",
              metrics: [{ label: "数据库大小(字节)", value: kv(evidence.databaseBytes) }],
              note: "来自 pg_database_size 的真实采样。",
              chart: "trend",
            }
          : noData(code, title, "采样无效，无法读取容量。");
      case "LOCK": {
        const lockFinding = findings.find((f) => String(f.check ?? "").includes("锁"));
        const waits = Number(evidence.lockWaits);
        const hasWait = Number.isFinite(waits) && waits > 0;
        if (lockFinding || hasWait)
          return {
            code,
            title,
            status: "WARNING",
            metrics: [{ label: "锁等待会话", value: Number.isFinite(waits) ? kv(waits) : "—" }],
            note: kv(lockFinding?.message ?? "存在锁等待，需进一步查看阻塞链与持续时间。"),
          };
        if (!valid) return noData(code, title, "采样无效，无法判定锁等待。");
        return {
          code,
          title,
          status: "NORMAL",
          metrics: [{ label: "锁等待会话", value: kv(waits) }],
          note: "本次采样未发现锁等待。阻塞链需 pg_blocking_pids() 证据，尚未接入。",
        };
      }
      case "BACKUP":
        return {
          code,
          title,
          status: "NO_DATA",
          metrics: [{ label: "采集状态", value: kv(evidence.backupMetrics ?? "UNCONFIGURED") }],
          note: "未配置备份数据接入。不可将缺失数据当成备份成功或失败。",
        };
      case "HEALTH_OVERVIEW": {
        const incomplete = findings.some(
          (f) => f.status === "INCOMPLETE" || f.status === "UNCONFIGURED",
        );
        return {
          code,
          title,
          status: incomplete ? "WARNING" : valid ? "NORMAL" : "NO_DATA",
          metrics: findings.map((f, i) => ({
            label: kv(f.check ?? `检查项 ${i + 1}`),
            value: kv(f.status ?? "—"),
          })),
          table: findings.length
            ? {
                columns: ["检查项", "状态", "说明"],
                rows: findings.map((f) => ({
                  cells: [kv(f.check), kv(f.status), kv(f.message)],
                  detail: [
                    { label: "检查项", value: kv(f.check) },
                    { label: "状态", value: kv(f.status) },
                    { label: "说明", value: kv(f.message) },
                  ],
                })),
              }
            : undefined,
          note: kv(payload.scope ?? "仅基础检查。"),
        };
      }
      case "VISUAL":
        // The charts are rendered from `report.visual`, which is aggregated from these
        // very chapters, so the real report can carry the same figure as the demo. When
        // there is no evidence the components show an explicit empty state rather than
        // an invented polygon.
        return {
          code,
          title,
          status: valid ? "NORMAL" : "NO_DATA",
          metrics: [],
          chart: "radar",
          note: "综合可视化由下方各章的真实状态聚合而成：雷达图为各维度正常项的占比，分布图为章节状态计数。",
        };
      default:
        return noData(
          code,
          title,
          "本次基础巡检未采集该维度证据；未接入采集器，不以模拟数值占位。",
        );
    }
  });

  const counts = chapters.reduce(
    (acc, c) => {
      acc[c.status.toLowerCase() === "no_data" ? "noData" : (c.status.toLowerCase() as keyof typeof acc)]++;
      return acc;
    },
    { severe: 0, warning: 0, normal: 0, noData: 0 },
  );
  // Legacy path: a report stored before the backend emitted per-chapter results. It is still read
  // correctly, but the derived chapters can never be richer than the flat evidence blob allowed.
  return assemble(row, payload, chapters, counts, instanceName);
}
