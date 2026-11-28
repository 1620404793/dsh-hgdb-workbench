import React, { useState } from "react";
import {
  downsample,
  fmtValue,
  hasValidSample,
  hostMetric,
  humanBytes,
  metric,
  series as toSeries,
  stateLabel,
  type MetricState,
  type AasSeries,
  type Rollup,
  type Sample,
} from "../monitorData.ts";
import { AasChart } from "./AasChart.tsx";

/**
 * Monitoring centre, driven entirely by real samples.
 *
 * <p>The layout is ported from the V6 prototype, but the data is not: every number comes from
 * `GET /monitor/{id}/history`, and a metric the server could not measure renders an explicit reason
 * (needs a baseline / needs the extension / collector not configured) instead of a curve. That distinction
 * is the whole point of this component — a chart drawn from nothing reads as a healthy idle instance.
 */

// Highgo 色系：键名保留原有语义（主序列 / 次序列 / 第三序列 / 预警 / 严重 / 正常），只换色值。
// 预警用偏黄的琥珀色，和品牌橙拉开距离，避免「主序列」与「预警」两条线分不清。
const C = {
  blue: "#f47421",
  aqua: "#3d3935",
  violet: "#a8a29e",
  orange: "#e3a008",
  red: "#d9534a",
  green: "#4c9a6a",
};

const fmt = (n: number) => Math.round(n).toLocaleString("zh-CN");

/** Nullable number → integer string; a missing reading stays "—" rather than becoming 0. */
function fmtNum(n: number | null | undefined): string {
  return typeof n === "number" && Number.isFinite(n) ? fmt(n) : "—";
}

/** UTC ISO timestamp → local "MM-dd HH:mm"; the payload stores UTC, panels show local. */
function fmtWhen(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.valueOf())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Bytes per second → MB/s for the chart axis. */
function toMbps(bytesPerSecond: number): number {
  return Math.round((bytesPerSecond / 1048576) * 100) / 100;
}

/** Bytes per second → a short label for the panel subtitle. */
function mbpsLabel(bytesPerSecond: number | null | undefined): string {
  if (typeof bytesPerSecond !== "number" || !Number.isFinite(bytesPerSecond)) return "—";
  return `${(bytesPerSecond / 1048576).toFixed(1)} MB/s`;
}

/** Quadratic-smoothed polyline through the sampled points. */
function smoothPath(pts: Array<[number, number]>): string {
  if (pts.length < 3)
    return pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  let d = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[i + 1];
    d += ` Q${x1.toFixed(1)},${y1.toFixed(1)} ${((x1 + x2) / 2).toFixed(1)},${((y1 + y2) / 2).toFixed(1)}`;
  }
  const [lx, ly] = pts[pts.length - 1];
  return `${d} L${lx.toFixed(1)},${ly.toFixed(1)}`;
}

interface Spec {
  label: string;
  color: string;
  vals: number[];
}

function LineSvg({
  specs,
  threshold,
  unit = "",
  hint = "60 分钟前",
}: {
  specs: Spec[];
  threshold?: number;
  unit?: string;
  hint?: string;
}) {
  const n = specs[0].vals.length;
  const raw = specs.flatMap((s) => s.vals);
  const min = Math.max(0, Math.floor(Math.min(...raw) * 0.79));
  const max = Math.ceil(Math.max(...raw) * 1.18);
  const dmax = max - min || 1;
  const X = (i: number) => 34 + (i / Math.max(1, n - 1)) * 448;
  const Y = (v: number) => 136 - ((v - min) / dmax) * 113;
  const ticks = [0, 1, 2, 3].map((i) => min + ((max - min) * i) / 3);

  return (
    <>
      <svg
        className="mon-chart"
        role="img"
        aria-label={specs.map((s) => s.label).join("、") + "折线趋势图"}
        viewBox="0 0 500 160"
        preserveAspectRatio="none"
      >
        {ticks.map((v, i) => (
          <g key={i}>
            <line x1="34" y1={Y(v)} x2="482" y2={Y(v)} stroke="#efece7" />
            <text x="27" y={Y(v) + 3} fill="#b5b0aa" fontSize="9" textAnchor="end">
              {v >= 1000 ? `${(v / 1000).toFixed(1)}k` : Math.round(v)}
            </text>
          </g>
        ))}
        {threshold !== undefined && (
          <line
            x1="34"
            y1={Y(threshold)}
            x2="482"
            y2={Y(threshold)}
            stroke={C.orange}
            strokeWidth="1.3"
            strokeDasharray="4 4"
          />
        )}
        {specs.map((s, k) => {
          const path = smoothPath(
            s.vals.map((v, i) => [X(i), Y(v)] as [number, number]),
          );
          const area = `${path} L${X(n - 1)},136 L34,136 Z`;
          return (
            <g key={s.label}>
              <path d={area} fill={s.color} opacity={k ? ".02" : ".065"} />
              <path
                d={path}
                stroke={s.color}
                strokeWidth="2.2"
                fill="none"
                strokeLinejoin="round"
                strokeLinecap="round"
              />
              {s.vals.map((v, i) =>
                i % 4 === 0 ? (
                  <circle key={i} cx={X(i)} cy={Y(v)} r="2.4" fill={s.color}>
                    <title>{`${s.label}：${v}${unit}（采样 ${i + 1}）`}</title>
                  </circle>
                ) : null,
              )}
            </g>
          );
        })}
        <text x="34" y="154" fill="#b5b0aa" fontSize="9">
          {hint}
        </text>
        <text x="482" y="154" textAnchor="end" fill="#b5b0aa" fontSize="9">
          现在
        </text>
      </svg>
      <div className="mon-legend">
        {specs.map((s) => (
          <span key={s.label}>
            <i style={{ background: s.color }} />
            {s.label}
          </span>
        ))}
        {threshold !== undefined && (
          <span>
            <i style={{ background: C.orange }} />
            阈值 {threshold}
            {unit}
          </span>
        )}
      </div>
    </>
  );
}

function Spark({ vals, color = C.blue }: { vals: number[]; color?: string }) {
  const max = Math.max(...vals);
  const min = Math.min(...vals);
  const den = max - min || 1;
  // A flat series has no low and high to map between; pinning it to the bottom would
  // read as "zero". Draw it down the middle instead.
  const flat = max - min < 1e-9;
  const ps = vals
    .map(
      (v, i) =>
        `${(i / Math.max(1, vals.length - 1)) * 100},${flat ? 18 : 33 - ((v - min) / den) * 28}`,
    )
    .join(" ");
  return (
    <svg className="spark" viewBox="0 0 100 36" preserveAspectRatio="none" aria-hidden="true">
      <polyline
        points={ps}
        fill="none"
        stroke={color}
        strokeWidth="1.8"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

function Gauge({
  pct,
  color = C.blue,
  label = "使用率",
}: {
  pct: number;
  color?: string;
  /** Caption under the number; the caller decides whether it is usage or headroom. */
  label?: string;
}) {
  const c = 2 * Math.PI * 38;
  const z = Math.max(0, Math.min(pct, 100));
  return (
    <div className="mon-donut">
      <svg viewBox="0 0 108 108" role="img" aria-label={`占比 ${Math.round(z)}%`}>
        <circle cx="54" cy="54" r="38" stroke="#efece7" strokeWidth="12" fill="none" />
        <circle
          cx="54"
          cy="54"
          r="38"
          stroke={color}
          strokeWidth="12"
          fill="none"
          strokeDasharray={`${((c * z) / 100).toFixed(1)} ${c.toFixed(1)}`}
          strokeLinecap="round"
          transform="rotate(-90 54 54)"
        />
      </svg>
      <div className="mon-donut-label">
        <b>{Math.round(z)}%</b>
        <span>{label}</span>
      </div>
    </div>
  );
}

function Bar({
  label,
  value,
  max,
  color = C.blue,
  note = "",
  onClick,
}: {
  label: string;
  value: number;
  max: number;
  color?: string;
  note?: string;
  onClick: () => void;
}) {
  return (
    <button className="mon-bar-item" type="button" onClick={onClick} title="点击查看演示证据">
      <span className="mon-bar-label">{label}</span>
      <span className="mon-bar-track">
        <i
          className="mon-bar-fill"
          style={{
            display: "block",
            width: `${Math.min(100, Math.round((value / max) * 100))}%`,
            background: color,
          }}
        />
      </span>
      <span className="mon-bar-val">
        {fmt(value)}
        {note}
      </span>
    </button>
  );
}

function Cap({
  label,
  used,
  unit = "%",
  color = C.blue,
  part = "",
}: {
  label: string;
  used: number;
  unit?: string;
  color?: string;
  part?: string;
}) {
  return (
    <div className="mon-capacity">
      <div className="mon-cap-row">
        <b>{label}</b>
        <span>
          {used}
          {unit}
          {part ? ` · ${part}` : ""}
        </span>
      </div>
      <div className="mon-cap-track">
        <i style={{ width: `${Math.max(0, Math.min(100, used))}%`, background: color }} />
      </div>
    </div>
  );
}


/**
 * Histogram over a set of measured durations.
 *
 * <p>Buckets are fixed so the shape is comparable between refreshes; the caption states that these are
 * per-statement averages, because pg_stat_statements has no per-execution distribution to draw.
 */
function Histogram({ values }: { values: number[] }) {
  const bounds = [0, 100, 250, 500, 1000, 2000, 5000];
  const labels = ["<100", "<250", "<500", "<1s", "<2s", "<5s", ">5s"];
  const bars = new Array(bounds.length).fill(0);
  for (const v of values) {
    let idx = bounds.length - 1;
    for (let i = 0; i < bounds.length; i++) {
      if (v < bounds[i]) {
        idx = Math.max(0, i - 1);
        break;
      }
    }
    bars[idx]++;
  }
  const max = Math.max(...bars, 1);
  return (
    <>
      <svg
        className="mon-chart"
        viewBox="0 0 500 160"
        preserveAspectRatio="none"
        role="img"
        aria-label="SQL 平均耗时分布直方图"
      >
        {[0, 1, 2, 3].map((i) => (
          <line key={i} x1="25" y1={134 - i * 36} x2="490" y2={134 - i * 36} stroke="#efece7" />
        ))}
        {bars.map((v, i) => (
          <g key={i}>
            <rect
              x={40 + i * 65}
              y={134 - (v / max) * 110}
              width="42"
              height={(v / max) * 110}
              rx="4"
              fill={i >= 4 ? C.orange : C.blue}
              opacity={i === 3 ? "1" : ".78"}
            >
              <title>{`平均耗时 ${labels[i]} ms：${v} 条语句`}</title>
            </rect>
            <text x={61 + i * 65} y="151" fontSize="9" fill="#a8a29e" textAnchor="middle">
              {labels[i]}
            </text>
          </g>
        ))}
      </svg>
      <div className="mon-legend">
        <span>
          <i style={{ background: C.blue }} />
          常规区间
        </span>
        <span>
          <i style={{ background: C.orange }} />
          高耗时区间
        </span>
      </div>
    </>
  );
}

/**
 * Blocking chains from pg_blocking_pids().
 *
 * <p>Rendered as rows rather than the prototype's fixed two-node diagram: a real chain has no fixed shape —
 * one blocker can hold several waiters and the depth varies — so a static picture would have to invent a
 * topology, which is exactly what this page must not do.
 */
function LockChainList({
  chains,
  onPick,
}: {
  chains: import("../monitorData.ts").LockChain[];
  onPick: (msg: string) => void;
}) {
  return (
    <>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>PID</th>
              <th>用户</th>
              <th>状态</th>
              <th>等待</th>
              <th>被谁阻塞</th>
              <th>语句</th>
            </tr>
          </thead>
          <tbody>
            {chains.map((c) => (
              <tr key={c.pid}>
                <td>
                  <button
                    type="button"
                    className="mon-btn"
                    onClick={() =>
                      onPick(
                        `PID ${c.pid}｜用户 ${c.user}｜等待 ${c.waitSeconds}s｜${c.queryHead ?? ""}`,
                      )
                    }
                  >
                    {c.pid}
                  </button>
                </td>
                <td>{c.user ?? "—"}</td>
                <td>{c.state ?? "—"}</td>
                <td>{c.waitSeconds ?? 0}s</td>
                <td>{(c.blockedBy ?? []).join(", ") || "—"}</td>
                <td title={c.queryHead}>{String(c.queryHead ?? "—").slice(0, 50)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="mon-chart-foot">
        <span>点击 PID 查看会话证据</span>
        <span>来源：pg_blocking_pids()（即时快照）</span>
      </div>
    </>
  );
}


/**
 * Alert counts per day, stacked by level.
 *
 * <p>Derived from the real event list rather than a fixed seven-column array, so a quiet week renders seven
 * short bars and a busy one renders tall ones. Groups by the date part of `createdAt`, which is UTC because
 * that is what the backend stores.
 */
function AlertTrendRows({
  alerts,
  onPick,
}: {
  alerts: AlertEvent[];
  onPick: (msg: string) => void;
}) {
  // Last seven calendar days, oldest first, so the chart always has the same width.
  const days: string[] = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000);
    days.push(d.toISOString().slice(0, 10));
  }
  const counts = days.map((day) => {
    const ofDay = alerts.filter((a) => String(a.createdAt ?? "").slice(0, 10) === day);
    return {
      day,
      critical: ofDay.filter((a) => a.level === "critical").length,
      warn: ofDay.filter((a) => a.level === "warn").length,
      info: ofDay.filter((a) => a.level === "info").length,
    };
  });
  const maxTotal = Math.max(...counts.map((c) => c.critical + c.warn + c.info), 1);
  return (
    <>
      <div className="mon-alert-bars">
        {counts.map((c) => {
          const total = c.critical + c.warn + c.info;
          const h = Math.max(2, (total / maxTotal) * 122);
          return (
            <div
              key={c.day}
              className="mon-alert-col"
              title={`${c.day} 严重${c.critical}/警告${c.warn}/提醒${c.info}`}
              onClick={() => onPick(`${c.day}：严重 ${c.critical}、警告 ${c.warn}、提醒 ${c.info}`)}
            >
              {total > 0 && (
                <div className="mon-alert-stack" style={{ height: `${h}px` }}>
                  <i style={{ height: `${(c.critical / total) * 100}%`, background: C.red }} />
                  <i style={{ height: `${(c.warn / total) * 100}%`, background: C.orange }} />
                  <i style={{ height: `${(c.info / total) * 100}%`, background: C.blue }} />
                </div>
              )}
              <small>{c.day.slice(5)}</small>
            </div>
          );
        })}
      </div>
      <div className="mon-legend">
        <span>
          <i style={{ background: C.red }} />
          严重
        </span>
        <span>
          <i style={{ background: C.orange }} />
          警告
        </span>
        <span>
          <i style={{ background: C.blue }} />
          提醒
        </span>
      </div>
    </>
  );
}

/** Rule water levels: current value against threshold for each evaluated rule. */
function AlertLevelRows({
  levels,
  onPick,
}: {
  levels: AlertLevel[];
  onPick: (msg: string) => void;
}) {
  if (levels.length === 0)
    return <PanelEmpty state={{ kind: "empty", reason: "尚无采样，规则水位未建立" }} need={1} have={0} />;
  return (
    <>
      {levels.map((lv) => {
        const pct = Math.min(100, Math.max(0, lv.ratioPct ?? 0));
        const color = lv.breaching
          ? lv.severity === "critical"
            ? C.red
            : C.orange
          : C.aqua;
        return (
          <button
            key={lv.rule}
            className="mon-bar-item"
            type="button"
            onClick={() =>
              onPick(
                `${lv.label}｜当前 ${lv.value}${lv.unit}｜阈值 ${lv.threshold}${lv.unit}｜${
                  lv.breaching ? "已越线（需连续 2 次触发告警）" : "正常"
                }`,
              )
            }
            title="点击查看规则水位"
          >
            <span className="mon-bar-label">{lv.label}</span>
            <span className="mon-bar-track">
              <i
                className="mon-bar-fill"
                style={{ display: "block", width: `${pct}%`, background: color }}
              />
            </span>
            <span className="mon-bar-val">
              {lv.value}
              {lv.unit} / {lv.threshold}
              {lv.unit}
            </span>
          </button>
        );
      })}
      <div className="mon-footer-note">
        近 7 天无告警事件，展示当前规则水位（占阈值百分比）。告警需连续 2 次越线才触发，恢复带 10% 迟滞。
      </div>
    </>
  );
}

/**
 * One alert event as the API returns it.
 *
 * <p>`acknowledgedAt` and `resolvedAt` are separate on purpose: the first means a human saw it, the second
 * means the metric recovered. Rendering them as one "handled" flag is how an alert page starts lying.
 */
export interface AlertEvent {
  id: string;
  datasourceId?: string;
  rule?: string;
  level?: string;
  status?: string;
  message?: string;
  metricValue?: string | null;
  threshold?: string | null;
  createdAt?: string;
  resolvedAt?: string | null;
  acknowledgedAt?: string | null;
  acknowledgedBy?: string | null;
  silencedUntil?: string | null;
}

/** One rule's current value versus its threshold, projected from the latest sample. */
export interface AlertLevel {
  label?: string;
  rule?: string;
  severity?: string;
  value?: number;
  threshold?: number;
  unit?: string;
  ratioPct?: number;
  breaching?: boolean;
}

/** One day of logical-backup executions, from /backups/timeline. */
export interface BackupDay {
  day: string;
  total: number;
  success: number;
  failed: number;
  running: number;
}

function levelTag(level?: string) {
  const cls = level === "critical" ? "danger" : level === "warn" ? "warn" : "";
  const label = level === "critical" ? "严重" : level === "warn" ? "警告" : "提醒";
  return <span className={`mon-tag ${cls}`}>{label}</span>;
}

/** panel/card/block helpers mirroring the prototype's template helpers. */
function Panel({
  head,
  sub,
  marker,
  children,
}: {
  head: string;
  sub?: string;
  marker?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="mon-panel">
      <div className="mon-panel-head">
        <div>
          <h3>{head}</h3>
          {sub ? <span>{sub}</span> : null}
        </div>
        {marker ? <span className="mark">{marker}</span> : null}
      </div>
      {children}
    </section>
  );
}

/**
 * A panel with nothing to draw.
 *
 * <p>Deliberately not an empty axis frame: a blank chart reads as "measured, value zero", which is the most
 * misleading thing a monitoring page can show. The reason is printed instead, and the wording comes from the
 * metric's own state so "needs a baseline" never reads as "needs the extension".
 */
function PanelEmpty({ state, need, have }: { state: MetricState; need: number; have: number }) {
  const reason =
    state.kind === "value" && have < need
      ? `已有 ${have} 个采样点，至少需要 ${need} 个才能成趋势`
      : stateLabel(state);
  return (
    <div className="mon-empty-chart">
      <strong>{reason}</strong>
      <span>该面板不显示 0：缺失数据与实测为零是两件事</span>
    </div>
  );
}

function Block({
  id,
  title,
  note,
  children,
}: {
  id: string;
  title: string;
  note: string;
  children: React.ReactNode;
}) {
  return (
    <section className="mon-block" id={`mon-${id}`}>
      <div className="mon-block-head">
        <h2>{title}</h2>
        <small>{note}</small>
      </div>
      {children}
    </section>
  );
}

function Kpi({
  label,
  value,
  sub,
  vals,
  color,
  critical,
  onClick,
}: {
  label: string;
  value: string;
  sub: string;
  vals: number[];
  color: string;
  critical?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`mon-kpi ${critical ? "critical" : ""}`}
      onClick={onClick}
      title="点击查看该指标的演示口径说明"
    >
      <div className="lb">
        {label}
        <span>↗</span>
      </div>
      <div className="v">{value}</div>
      <div className="s">{sub}</div>
      <Spark vals={vals} color={color} />
    </button>
  );
}



/**
 * Memoized: the demo tree is ~1400 nodes with its own local state. Parent state
 * changes (tab switching, sampling, etc.) must not force this static view to
 * re-render — only its own controls should.
 */
export const MonitorV6Demo = React.memo(function MonitorV6Demo({
  leading,
  samples,
  rollups,
  aas,
  range,
  onRangeChange,
  loading,
  onRefresh,
  usingRollup,
  alerts,
  alertLevels,
  backupTimeline,
  onAcknowledge,
}: {
  /**
   * Left-hand toolbar content owned by the tab (datasource picker). Rendered in
   * the same row as the view controls so the whole toolbar is a single line.
   */
  leading?: React.ReactNode;
  /** Real samples, oldest first. Empty means the instance has never been sampled. */
  samples: Sample[];
  /** Hourly rollups, used when the selected range outlives the raw sample window. */
  rollups: Rollup[];
  /** AAS window by wait category; null means the read failed and the block says so on its own. */
  aas: AasSeries | null;
  range: string;
  onRangeChange: (next: string) => void;
  loading: boolean;
  onRefresh: () => void;
  /** True when the chart below is drawing rollup buckets rather than raw samples. */
  usingRollup: boolean;
  /** Real alert events from /alerts. Never synthesised: an empty list means no alerts. */
  alerts: AlertEvent[];
  /** Rule water levels (current value vs threshold) from /alert-levels, shown even with zero events. */
  alertLevels: AlertLevel[];
  /** Seven-day logical-backup execution counts from /backups/timeline; empty means no records reported. */
  backupTimeline: BackupDay[];
  /** Marks one alert as seen by a human. Deliberately cannot resolve it. */
  onAcknowledge: (id: string) => Promise<void>;
}) {
  const [hint, setHint] = useState("");
  const [only, setOnly] = useState("全部");

  const latest = samples.length ? samples[samples.length - 1] : undefined;
  // Counts drive the KPI and the donut; derived here so the two can never disagree.
  const openCount = alerts.filter((a) => a.status !== "RESOLVED").length;
  const filteredAlerts =
    only === "全部" ? alerts : alerts.filter((a) => a.level === only);
  // One point per sample: every series is aligned so the tooltip index means the same moment everywhere.
  const pick = (key: keyof Sample) => downsample(toSeries(samples, key), 80);

  const con = pick("connections");
  const tps = pick("tps");
  const roll = pick("rollbackTps");
  const locks = pick("lockWaits");
  const activeSeries = pick("activeSessions");
  const longestTx = pick("longestTxSeconds");
  const cacheHit = pick("cacheHitRatio");
  const walBytes = pick("walBytesPerSecond");
  const tempBytes = pick("tempBytesPerSecond");
  const loadSeries = downsample(toSeries(samples, "loadAverage1m"), 80);
  // CPU needs the first sample only to establish a baseline, so its usable series can be one point shorter.
  const cpuSeries = downsample(toSeries(samples, "cpuUsagePercent"), 80);
  // Disk throughput arrives as bytes per second; the chart plots MB/s so the axis stays readable.
  const memSeries = downsample(toSeries(samples, "memoryUsagePercent"), 80);
  const diskRead = downsample(toSeries(samples, "diskReadBytesPerSecond"), 80).map(toMbps);
  const diskWrite = downsample(toSeries(samples, "diskWriteBytesPerSecond"), 80).map(toMbps);
  const dbSize = pick("databaseBytes");
  // Bytes are unreadable in a GB axis; convert once so the chart labels stay honest.
  const dbSizeGb = dbSize.map((v) => Math.round((v / 1024 / 1024 / 1024) * 100) / 100);

  // Object-size history: each sample carries the top tables' sizes, so we can show both the current
  // ranking and the change since the first sample in the window — without a separate snapshot table.
  const objectSizeRows = (() => {
    const withSizes = samples.filter((s) => Array.isArray(s.objectSizes) && s.objectSizes.length > 0);
    if (withSizes.length === 0) return [];
    const first = withSizes[0];
    const last = withSizes[withSizes.length - 1];
    const sizeOf = (s: Sample, name: string) =>
      s.objectSizes?.find((o) => o.object === name)?.bytes ?? null;
    return (last.objectSizes ?? [])
      .map((o) => {
        const name = o.object ?? "";
        const bytes = o.bytes ?? 0;
        const before = sizeOf(first, name);
        const delta = before != null && before > 0 ? (bytes - before) / before : null;
        return { name, bytes, delta };
      })
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 8);
  })();

  const connState = metric(samples, "connections");
  const tpsState = metric(samples, "tps", "tpsStatus");
  const lockState = metric(samples, "lockWaits");
  const sqlMeanState = metric(samples, "sqlMeanMs", "sqlMeanMsStatus");
  // Every host metric resolves through the same vocabulary, so one panel cannot claim "未采集" while
  // another silently reports 0. A missing reading is a reason, never a number.
  const cpuState = hostMetric(latest, "cpuUsagePercent");
  const memState = hostMetric(latest, "memoryUsagePercent");
  const swapState = hostMetric(latest, "swapUsagePercent");
  const fsState = hostMetric(latest, "fsUsagePercent");
  const diskState = hostMetric(latest, "diskReadBytesPerSecond");
  // 旧版本本地服务只上报 CPU/内存/文件系统：两个新指标都不存在。此时不能说
  // 「ps 不可用」——那会把「后端没这段代码」误报成权限问题。
  const hostCollectorStale =
    latest?.hostMetrics === "VALID" &&
    latest?.processCount == null &&
    latest?.diskDeviceCount == null;
  // A valid host probe with physical disks but no rate means "waiting for the second
  // probe", which must read differently from "collector not configured".
  const diskAwaitingBaseline =
    latest?.hostMetrics === "VALID" &&
    latest?.diskDeviceCount != null &&
    diskState.kind !== "value";
  // ps reports the process list sorted by CPU; the bars scale against one full core
  // (100%) so a number above 100 still reads correctly on a multi-core host.
  const processes = latest?.topProcesses ?? [];
  const processState: MetricState =
    latest?.hostMetrics === "VALID" && processes.length === 0
      ? { kind: "empty", reason: "未读取到进程列表：ps 不可用或当前账号无权查看" }
      : hostMetric(latest, "processCount");
  const processCpuScale = Math.max(100, ...processes.map((p) => p.cpuPercent));
  // The SQL chapter has one state for five panels; it is either a value, a reason the extension is absent,
  // or a reason the query failed. Deriving it once keeps the five panels from disagreeing.
  const sqlMessage = latest?.sqlMessage;
  const sqlFailed = sqlMeanState.kind === "query-failed";
  // The WAL rate now has two sources (pg_stat_wal on PG14+, the LSN offset before that), so the panel names
  // which one produced the number instead of implying the older servers simply cannot measure it.
  const walSource = latest?.walSource;
  const walSourceLabel =
    walSource === "pg_stat_wal"
      ? "来源 pg_stat_wal"
      : walSource === "pg_current_wal_lsn"
        ? "来源 pg_current_wal_lsn 差分"
        : undefined;
  const walState: MetricState =
    latest?.walBytesPerSecondStatus === "VIEW_MISSING"
      ? {
          kind: "unsupported",
          reason: "pg_stat_wal 与 pg_current_wal_lsn 均不可读，本实例无法推导 WAL 速率",
        }
      : { kind: "baseline" };

  const rangeHint =
    range === "7d" ? "7 天前" : range === "24h" ? "24 小时前" : range === "6h" ? "6 小时前"
      : range === "15m" ? "15 分钟前" : "60 分钟前";
  const rangeLabel =
    range === "7d" ? "近 7 天" : range === "24h" ? "近 24 小时" : range === "6h" ? "近 6 小时"
      : range === "15m" ? "15 分钟" : "近 1 小时";

  const usable = hasValidSample(samples) || rollups.length > 0;

  return (
    <div className="mon-v3">
      <div className="mon-tool-row">
        {leading ? <div className="mon-tool-lead">{leading}</div> : null}
        <div className="mon-controls">
          <select value={range} onChange={(e) => onRangeChange(e.target.value)} aria-label="时间范围">
            <option value="15m">15 分钟</option>
            <option value="1h">近 1 小时</option>
            <option value="6h">近 6 小时</option>
            <option value="24h">近 24 小时</option>
            <option value="7d">近 7 天</option>
          </select>
          <button type="button" className="mon-btn" disabled={loading} onClick={onRefresh} title="立即对实例执行一次采样并刷新图表">
            {loading ? "采样中…" : "↻ 刷新"}
          </button>
          <button type="button" className="mon-btn" onClick={() => setHint("告警规则在配置中心统一管理：连接数阈值可调，其余规则使用固定阈值并支持持续判定与滞回恢复")}>
            ⚙ 告警规则
          </button>
          <button type="button" className="mon-btn" onClick={() => setHint("导出报告需要后端生成报表，本版本未开放")}>
            导出报告
          </button>
          <button type="button" className="mon-btn primary" onClick={() => setHint("AI 诊断需要接入模型服务，本版本未开放")}>
            ✦ AI 诊断
          </button>
        </div>
      </div>
      {hint && (
        <div className="mon-hint" role="status" onClick={() => setHint("")}>
          {hint}
        </div>
      )}
      {usingRollup && (
        <div className="mon-footer-note">
          当前范围超过原始采样保留期（默认 7 天），图表来自按小时汇总的 rollup 数据；
          峰值取该小时内最高值，不是平均值。
        </div>
      )}

      <Block id="performance" title="01 / 核心性能趋势" note="来自真实采样 · 计数器类指标为差分速率，无基线时如实标注">
        <div className="mon-kpis">
          <Kpi
            label="连接使用率"
            value={connState.kind === "value" && latest?.connectionUsagePercent != null ? `${latest.connectionUsagePercent}%` : "—"}
            sub={latest?.maxConnections ? `${latest.connections ?? "—"} / ${latest.maxConnections} · 预警阈值见配置中心` : "最大连接数未知"}
            vals={con}
            color={C.blue}
            onClick={() => setHint("连接使用率 = 当前连接数 / max_connections；阈值在配置中心统一设置")}
          />
          <Kpi
            label="TPS"
            value={fmtValue(tpsState, 2)}
            sub={tpsState.kind === "value" ? "commit + rollback 差分 / 秒" : stateLabel(tpsState)}
            vals={tps}
            color={C.aqua}
            onClick={() => setHint("TPS 由 xact_commit + xact_rollback 两次采样差分求得；首次采样无基线时不显示数值")}
          />
          <Kpi
            label="平均 SQL 耗时"
            value={sqlMeanState.kind === "value" ? `${fmtValue(sqlMeanState, 1)} ms` : "—"}
            sub={sqlMeanState.kind === "value" ? "pg_stat_statements mean_exec_time" : stateLabel(sqlMeanState)}
            vals={[]}
            color={C.violet}
            onClick={() => setHint("pg_stat_statements 记录的是每条语句的平均执行时间，不是 P95 分位；本平台不把均值标成 P95")}
          />
          <Kpi
            label="慢 SQL"
            value={
              latest?.topSql && latest.topSql.length > 0 ? String(latest.topSql.length) : "—"
            }
            sub={
              sqlFailed
                ? "统计视图不可读"
                : latest?.slowSql === "EXTENSION_MISSING"
                  ? "需安装 pg_stat_statements"
                  : "按总耗时 Top 5"
            }
            vals={[]}
            color={C.orange}
            onClick={() =>
              setHint(
                sqlFailed
                  ? `SQL 统计不可读：${sqlMessage ?? "视图查询被拒绝"}。这不是「没有慢 SQL」。`
                  : "慢 SQL 来自 pg_stat_statements；未安装扩展时该列不可用，不显示 0",
              )
            }
          />
          <Kpi
            label="锁等待"
            value={fmtValue(lockState)}
            sub={latest?.longestTxSeconds != null ? `最长事务 ${latest.longestTxSeconds} 秒` : "单位：会话数"}
            vals={locks}
            color={C.red}
            onClick={() => setHint("锁等待为 wait_event_type='Lock' 的会话数即时值")}
          />
          <Kpi
            label="缓存命中率"
            value={latest?.cacheHitRatio != null ? `${(latest.cacheHitRatio * 100).toFixed(2)}%` : "—"}
            sub="blks_hit / (blks_hit + blks_read)"
            vals={cacheHit}
            color={C.green}
            onClick={() => setHint("命中率为累计口径；曲线是 blks_hit 的增量速率，不是命中率本身")}
          />
          <Kpi
            label="复制积压"
            value={
              latest?.replication && latest.replication.length
                ? humanBytes(Math.max(...latest.replication.map((r) => r.lagBytes ?? 0)))
                : "—"
            }
            sub={
              latest?.replication?.length
                ? `${latest.replication.length} 个下游备库`
                : "无下游备库（单机拓扑正常）"
            }
            vals={[]}
            color={C.blue}
            onClick={() => setHint("积压为主库视角的 WAL 字节差；备库自身延迟需在备库执行")}
          />
          <Kpi
            label="活动告警"
            value={String(openCount)}
            sub="未恢复 · 见 09 区块明细"
            vals={[]}
            color={C.red}
            critical
            onClick={() =>
              setHint(openCount ? "存在未恢复告警，详见 09 / 告警中心" : "当前无未恢复告警")
            }
          />
        </div>
        <div className="mon-groups">
          {[
            ["趋势", "performance"], ["SQL", "sql"], ["锁会话", "locks"], ["主备", "replica"], ["容量", "storage"],
            ["主机", "host"], ["对象", "objects"], ["备份", "backup"], ["告警", "alerts"],
          ].map(([label, id]) => (
            <a key={id} className="mon-anchor" href={`#mon-${id}`}>
              {label}
            </a>
          ))}
        </div>
        <div className="mon-status-line">
          <span className={`mon-tag ${usable ? "good" : "warn"}`}>
            {usable
              ? `采样正常 · ${rangeLabel}`
              : latest?.quality === "FAILED"
                ? "采样失败"
                : "等待首轮采集"}
          </span>
          <span className="mon-tag">
            版本 {String(latest?.capabilities?.serverVersionNum ?? "—")}
          </span>
          <span className={`mon-tag ${latest?.capabilities?.pgStatStatements === "AVAILABLE" ? "good" : "warn"}`}>
            pg_stat_statements：
            {latest?.capabilities?.pgStatStatements === "AVAILABLE"
              ? "已安装"
              : latest?.capabilities
                ? "未安装"
                : "未探测"}
          </span>
          <span className={`mon-tag ${latest?.hostMetrics === "VALID" ? "good" : "warn"}`}>
            主机采集器：
            {latest?.hostMetrics === "VALID"
              ? "已接入"
              : latest?.hostMetrics === "FAILED"
                ? "采集失败"
                : "未配置"}
          </span>
          <span style={{ marginLeft: "auto", color: "#a8a29e" }}>
            {latest?.sampleTime ? `最近采样 ${String(latest.sampleTime).slice(11, 19)} UTC` : "尚无采样"}
          </span>
        </div>
        {latest?.quality === "FAILED" && (
          // Naming the failure matters more than an empty panel: "no data" and "cannot reach the
          // instance" call for completely different actions from the operator.
          <div className="ins-hint" role="status">
            采样失败：{latest.message ?? "无法连接实例或读取统计视图"}
            。连接恢复后点「刷新」重新采样；面板保持空态而不显示 0。
          </div>
        )}
        <div className="mon-grid-2">
          <Panel head="连接与会话" sub="活跃 / 总连接 · 单位：连接数">
            {con.length >= 2 ? (
              <LineSvg
                specs={[
                  { label: "总连接", color: C.blue, vals: con },
                  { label: "活动会话", color: C.aqua, vals: activeSeries },
                ]}
                hint={rangeHint}
              />
            ) : (
              <PanelEmpty state={connState} need={2} have={con.length} />
            )}
          </Panel>
          <Panel head="TPS 与回滚" sub="提交 + 回滚差分 · 单位：事务/秒">
            {tps.length >= 2 ? (
              <LineSvg
                specs={[
                  { label: "TPS", color: C.aqua, vals: tps },
                  { label: "回滚 TPS", color: C.orange, vals: roll },
                ]}
                hint={rangeHint}
              />
            ) : (
              <PanelEmpty state={tpsState} need={2} have={tps.length} />
            )}
          </Panel>
          <Panel head="锁等待与长事务" sub="单位：会话数 / 秒">
            {locks.length >= 2 ? (
              <LineSvg
                specs={[
                  { label: "锁等待会话", color: C.red, vals: locks },
                  { label: "最长事务（秒）", color: C.orange, vals: longestTx },
                ]}
                hint={rangeHint}
              />
            ) : (
              <PanelEmpty state={lockState} need={2} have={locks.length} />
            )}
          </Panel>
          <Panel
            head="WAL 生成与临时文件"
            sub={`差分速率 · 单位：字节/秒${walSourceLabel ? ` · ${walSourceLabel}` : ""}`}
          >
            {walBytes.length >= 2 || tempBytes.length >= 2 ? (
              <LineSvg
                specs={[
                  { label: "WAL 字节/秒", color: C.blue, vals: walBytes },
                  { label: "临时文件字节/秒", color: C.orange, vals: tempBytes },
                ]}
                hint={rangeHint}
              />
            ) : (
              <PanelEmpty state={walState} need={2} have={Math.max(walBytes.length, tempBytes.length)} />
            )}
          </Panel>
        </div>
      </Block>

      <Block id="sql" title="02 / SQL 性能画像" note="pg_stat_statements 为累计统计 · 未安装或不可读时本区块如实给出原因">
        {sqlFailed && (
          // The failure has to be louder than an empty panel: five panels each printing "暂无数据" is
          // indistinguishable from a quiet instance, and that is how a broken query stayed unnoticed.
          <div className="ins-hint" role="status">
            SQL 统计不可读：{sqlMessage ?? "已找到视图但查询被拒绝，请检查该视图的 SELECT 权限"}。
            面板保持空态而不显示 0，以免把「查不到」当成「没有慢 SQL」。
          </div>
        )}
        <div className="mon-grid-2">
          <Panel
            head="Top 5 高耗时 SQL"
            sub="按累计总耗时排序 · 单位：ms"
            marker={
              latest?.slowSql === "EXTENSION_MISSING"
                ? "需扩展"
                : sqlFailed
                  ? "查询失败"
                  : undefined
            }
          >
            {latest?.topSql && latest.topSql.length > 0 ? (
              (() => {
                const maxTotal = Math.max(...latest.topSql.map((q) => q.totalMs ?? 0), 1);
                return latest.topSql.map((q) => (
                  <Bar
                    key={String(q.queryId)}
                    label={`QID ${String(q.queryId).slice(0, 8)}`}
                    value={Math.round(q.totalMs ?? 0)}
                    max={maxTotal}
                    color={C.red}
                    note="ms"
                    onClick={() =>
                      setHint(
                        `QID ${q.queryId}｜平均 ${q.meanMs}ms｜调用 ${q.calls} 次｜${String(q.queryHead ?? "").slice(0, 120)}`,
                      )
                    }
                  />
                ));
              })()
            ) : (
              <PanelEmpty state={sqlMeanState} need={1} have={0} />
            )}
          </Panel>
          <Panel head="SQL 语句耗时分布" sub="按平均耗时分桶 · 统计语句数量">
            {latest?.topSql && latest.topSql.length > 0 ? (
              <Histogram values={latest.topSql.map((q) => q.meanMs ?? 0)} />
            ) : (
              <PanelEmpty state={sqlMeanState} need={1} have={0} />
            )}
          </Panel>
          <Panel head="调用次数 Top" sub="累计调用次数 · 反映热点语句">
            {latest?.topSql && latest.topSql.length > 0 ? (
              (() => {
                const maxCalls = Math.max(...latest.topSql.map((q) => q.calls ?? 0), 1);
                return latest.topSql.map((q) => (
                  <Bar
                    key={String(q.queryId)}
                    label={`QID ${String(q.queryId).slice(0, 8)}`}
                    value={q.calls ?? 0}
                    max={maxCalls}
                    color={C.blue}
                    note="次"
                    onClick={() => setHint(`QID ${q.queryId}｜累计调用 ${q.calls} 次`)}
                  />
                ));
              })()
            ) : (
              <PanelEmpty state={sqlMeanState} need={1} have={0} />
            )}
          </Panel>
          <Panel head="临时文件增长" sub="差分速率 · 单位：字节/秒">
            {tempBytes.length >= 2 ? (
              <LineSvg
                specs={[{ label: "临时文件字节/秒", color: C.orange, vals: tempBytes }]}
                hint={rangeHint}
              />
            ) : (
              <PanelEmpty state={{ kind: "baseline" }} need={2} have={tempBytes.length} />
            )}
          </Panel>
        </div>
        <div className="mon-panel" style={{ marginTop: 13 }}>
          <div className="mon-panel-head">
            <div>
              <h3>TOP SQL 明细</h3>
              <span>queryid、平均耗时、调用次数 · 文本已截断，敏感值不落库</span>
            </div>
            <button
              type="button"
              className="mon-btn ghost"
              onClick={() => setHint("AI 分析需要接入模型服务，本版本未开放")}
            >
              AI 分析慢 SQL
            </button>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>SQL 摘要</th>
                  <th>平均耗时</th>
                  <th>累计总耗时</th>
                  <th>调用次数</th>
                  <th>返回行数</th>
                </tr>
              </thead>
              <tbody>
                {latest?.topSql && latest.topSql.length > 0 ? (
                  latest.topSql.map((q) => (
                    <tr key={String(q.queryId)}>
                      <td title={String(q.queryHead ?? "")}>
                        {String(q.queryHead ?? "—").slice(0, 70)}
                      </td>
                      <td>{q.meanMs ?? "—"} ms</td>
                      <td>{Math.round(q.totalMs ?? 0).toLocaleString("zh-CN")} ms</td>
                      <td>{q.calls ?? 0}</td>
                      <td>{q.rows ?? 0}</td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={5}>
                      {latest?.slowSql === "EXTENSION_MISSING"
                        ? "pg_stat_statements 未安装：请在实例上执行 CREATE EXTENSION pg_stat_statements 并加入 shared_preload_libraries，重启后本区块显示真实数据。"
                        : sqlFailed
                          ? `查询失败：${sqlMessage ?? "视图不可读"}。这不是「没有慢 SQL」，请先修复权限或视图后再刷新。`
                          : "已读取 pg_stat_statements，但当前没有调用次数大于 0 的语句。"
                      }
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <div className="mon-footer-note">
            口径：pg_stat_statements 是累计统计，Top 排行按累计总耗时降序；它不记录单次执行耗时分布，
            因此本页不提供 P95，只提供每条语句的平均耗时。
          </div>
        </div>
      </Block>

      <Block
        id="aas"
        title="03 / 性能洞察"
        note="AAS 为采样点活跃会话均值 · 按等待类别堆叠 · 缺桶不补零"
      >
        <AasChart data={aas} loading={loading} />
      </Block>

      <Block id="locks" title="04 / 锁等待与会话" note="阻塞链与等待事件为即时快照 · 不是历史累计">
        <div className="mon-row-panels">
          <Panel
            head="锁阻塞链 / PID 关系图"
            sub={latest?.lockChains?.length ? `${latest.lockChains.length} 条阻塞链` : "当前无阻塞链"}
            marker={latest?.lockChainsStatus === "UNSUPPORTED_FUNCTION" ? "不支持" : undefined}
          >
            {latest?.lockChainsStatus === "UNSUPPORTED_FUNCTION" ? (
              <PanelEmpty state={{ kind: "unsupported" }} need={1} have={0} />
            ) : latest?.lockChains && latest.lockChains.length > 0 ? (
              <LockChainList chains={latest.lockChains} onPick={setHint} />
            ) : (
              <PanelEmpty state={{ kind: "empty", reason: "当前没有会话处于阻塞链中" }} need={1} have={0} />
            )}
          </Panel>
          <Panel head="等待事件 Top" sub="当前等待会话数 · 即时快照 · 只统计客户端后端">
            {latest?.waitEventsStatus === "UNREADABLE" ? (
              // The query failed, so an empty list here would read as "nothing is waiting".
              <PanelEmpty state={{ kind: "query-failed", reason: "等待事件视图不可读，请检查统计权限" }} need={1} have={0} />
            ) : latest?.waitEvents && latest.waitEvents.length > 0 ? (
              (() => {
                const maxSessions = Math.max(...latest.waitEvents.map((w) => w.sessions ?? 0), 1);
                return latest.waitEvents.map((w) => (
                  <Bar
                    key={`${w.type}-${w.event}`}
                    label={`${w.type ?? "?"}:${w.event ?? "?"}`}
                    value={w.sessions ?? 0}
                    max={maxSessions}
                    color={C.orange}
                    note="会话"
                    onClick={() => setHint(`等待事件 ${w.type}:${w.event}｜当前 ${w.sessions} 个会话`)}
                  />
                ));
              })()
            ) : (
              <PanelEmpty state={{ kind: "empty", reason: "当前没有客户端后端处于等待状态" }} need={1} have={0} />
            )}
            <div className="mon-summary-stat">
              <span>
                最长事务：
                {latest?.longestTxSeconds != null ? `${latest.longestTxSeconds} 秒` : "—"}
              </span>
              <span>
                idle in transaction：{latest?.idleInTransaction ?? "—"}
              </span>
            </div>
          </Panel>
        </div>
      </Block>

      <Block id="replica" title="05 / 主备复制与 WAL" note="主库视角采集 · 单机实例无下游备库属正常拓扑">
        <div className="mon-grid-2">
          <Panel
            head="主备拓扑"
            sub="pg_stat_replication · Streaming 状态"
            marker={latest?.replication?.length ? `${latest.replication.length} 个下游` : "无下游"}
          >
            {latest?.replication && latest.replication.length > 0 ? (
              <div className="mon-objects">
                {latest.replication.map((r) => (
                  <div key={r.application} className="mon-object-card">
                    <strong>{r.application || "unnamed"}</strong>
                    <span className={`mon-tag ${r.state === "streaming" ? "good" : "warn"}`}>
                      {r.state ?? "unknown"}
                    </span>
                    <p>
                      同步方式 {r.syncState ?? "—"} · 延迟 {r.lagSeconds ?? 0}s /{" "}
                      {humanBytes(r.lagBytes ?? 0)}
                    </p>
                  </div>
                ))}
              </div>
            ) : (
              <PanelEmpty
                state={{
                  kind: "empty",
                  reason: "当前实例没有下游备库；若本机应为备库，请从备库侧查看 receiver 状态",
                }}
                need={1}
                have={0}
              />
            )}
          </Panel>
          <Panel
            head="WAL 生成速率"
            sub={`差分速率 · 单位：字节/秒${walSourceLabel ? ` · ${walSourceLabel}` : ""}`}
          >
            {walBytes.length >= 2 ? (
              <LineSvg
                specs={[{ label: "WAL 字节/秒", color: C.blue, vals: walBytes }]}
                hint={rangeHint}
              />
            ) : (
              <PanelEmpty state={walState} need={2} have={walBytes.length} />
            )}
          </Panel>
          <Panel head="WAL 归档状态" sub="archive_mode 与归档失败计数">
            <div className="mon-summary-stat">
              <span>archive_mode：{latest?.archiveMode ?? "—"}</span>
              <span>已归档：{latest?.archivedCount ?? "—"}</span>
              <span>失败次数：{latest?.archiveFailures ?? "—"}</span>
            </div>
            <div className="mon-footer-note">
              {latest?.archiveMode === "off"
                ? "archive_mode=off：无法做时间点恢复，请确认业务是否接受。"
                : "只能观测归档链路；逻辑备份（pg_dump/第三方工具）状态需外部系统接入。"}
            </div>
          </Panel>
          <Panel
            head="复制槽积压"
            sub="保留 WAL 量 · 单位：字节"
            marker={latest?.replicationSlotsStatus === "VIEW_MISSING" ? "视图缺失" : undefined}
          >
            {latest?.replicationSlotsStatus === "VIEW_MISSING" ? (
              <PanelEmpty state={{ kind: "unsupported" }} need={1} have={0} />
            ) : latest?.replicationSlots && latest.replicationSlots.length > 0 ? (
              (() => {
                const maxRetained = Math.max(
                  ...latest.replicationSlots.map((s) => s.retainedBytes ?? 0),
                  1,
                );
                // An invalidated slot has no retained value to plot: the server already discarded the
                // WAL. Zeroing it would paint the worst state as the healthiest bar, so it gets its
                // own label and colour instead of a number.
                return latest.replicationSlots.map((s) => {
                  const lost = s.invalidated || s.walStatus === "lost";
                  if (lost)
                    return (
                      <Bar
                        key={s.name}
                        label={`${s.name}（已失效）`}
                        value={0}
                        max={Math.max(1, Math.round(maxRetained / 1024 / 1024))}
                        color={C.red}
                        note="WAL 已回收"
                        onClick={() =>
                          setHint(
                            `复制槽 ${s.name}｜wal_status=lost，WAL 已被回收，消费端无法续传，需重建并重灌全量`,
                          )
                        }
                      />
                    );
                  const retained = s.retainedBytes;
                  // A missing reading stays "不可读": on a live slot the server could not compute it,
                  // which is a different fact from "holds no WAL".
                  return (
                    <Bar
                      key={s.name}
                      label={`${s.name}${s.active ? "" : "（未激活）"}`}
                      value={retained == null ? 0 : Math.round(retained / 1024 / 1024)}
                      max={Math.max(1, Math.round(maxRetained / 1024 / 1024))}
                      color={s.active ? C.aqua : C.orange}
                      note={retained == null ? "不可读" : "MB"}
                      onClick={() =>
                        setHint(
                          `复制槽 ${s.name}｜保留 ${retained == null ? "不可读" : humanBytes(retained)}`,
                        )
                      }
                    />
                  );
                });
              })()
            ) : (
              <PanelEmpty state={{ kind: "empty", reason: "当前没有复制槽" }} need={1} have={0} />
            )}
          </Panel>
        </div>
      </Block>

      <Block id="storage" title="06 / 容量与存储" note="库内可测逻辑大小 · 磁盘剩余率需主机采集器">
        <div className="mon-grid-2">
          <Panel head="数据库大小与增长" sub="pg_database_size · 单位：GB" marker="真实采样">
            {dbSize.length >= 2 ? (
              <LineSvg
                specs={[{ label: "数据库大小 GB", color: C.blue, vals: dbSizeGb }]}
                hint={rangeHint}
              />
            ) : (
              <PanelEmpty
                state={metric(samples, "databaseBytes")}
                need={2}
                have={dbSize.length}
              />
            )}
          </Panel>
          <Panel head="当前数据库大小" sub="最近一次采样">
            <div className="mon-summary-stat">
              <span>库大小：{humanBytes(latest?.databaseBytes ?? null)}</span>
              <span>缓存命中率：{latest?.cacheHitRatio != null ? `${(latest.cacheHitRatio * 100).toFixed(2)}%` : "—"}</span>
            </div>
            <div className="mon-footer-note">
              数据库连接只能读到逻辑大小；宿主文件系统剩余空间是另一个指标，缺失时必须显示未知。
            </div>
          </Panel>
          <Panel
            head="文件系统占用"
            sub={
              fsState.kind === "value"
                ? `${latest?.fsMount ?? "主机"} · 剩余 ${(100 - fsState.value).toFixed(1)}%`
                : "需主机侧采集器"
            }
            marker={fsState.kind === "value" ? "已接入" : "未接入"}
          >
            {fsState.kind === "value" ? (
              <div className="mon-donut-grid">
                {/* The gauge shows the used share of the fullest mount; free space is the subtitle, so the
                    number and its caption cannot disagree about which way the percentage runs. */}
                <Gauge pct={fsState.value} label="已用" color={fsState.value > 85 ? C.red : C.green} />
                <div style={{ minWidth: 140, flex: 1 }}>
                  <Cap
                    label="剩余空间"
                    used={Math.round((100 - fsState.value) * 10) / 10}
                    color={C.orange}
                  />
                  <div className="mon-footer-note">
                    可用 {humanBytes(latest?.fsAvailableBytes ?? null)} / 共{" "}
                    {humanBytes(latest?.fsTotalBytes ?? null)}
                  </div>
                </div>
              </div>
            ) : (
              <PanelEmpty state={fsState} need={1} have={0} />
            )}
          </Panel>
          <Panel
            head="WAL / 临时文件趋势"
            sub={`差分速率 · 单位：字节/秒${walSourceLabel ? ` · ${walSourceLabel}` : ""}`}
          >
            {walBytes.length >= 2 || tempBytes.length >= 2 ? (
              <LineSvg
                specs={[
                  { label: "WAL 字节/秒", color: C.red, vals: walBytes },
                  { label: "临时文件字节/秒", color: C.orange, vals: tempBytes },
                ]}
                hint={rangeHint}
              />
            ) : (
              <PanelEmpty state={walState} need={2} have={Math.max(walBytes.length, tempBytes.length)} />
            )}
          </Panel>
        </div>
      </Block>

      <Block id="host" title="07 / 主机资源" note="CPU／内存／Swap／磁盘 I/O 需主机采集器 · 数据库连接无法提供">
        <div className="mon-grid-2">
          <Panel
            head="CPU / 负载"
            sub={
              cpuState.kind === "value"
                ? `CPU ${cpuState.value.toFixed(1)}% · 负载 1m ${latest?.loadAverage1m ?? "—"}${
                    latest?.cpuCount ? `（${latest.cpuCount} 核）` : ""
                  }`
                : cpuState.kind === "unconfigured"
                  ? "需主机采集器（SSH 读取 /proc）"
                  : "CPU 使用率 · 需两次采样计算差分"
            }
            marker={cpuState.kind === "value" ? "已接入" : "未采集"}
          >
            {cpuSeries.length >= 2 ? (
              <LineSvg
                specs={[{ label: "CPU 使用率 %", color: C.blue, vals: cpuSeries }]}
                unit="%"
                hint={rangeHint}
              />
            ) : (
              <PanelEmpty state={cpuState} need={2} have={cpuSeries.length} />
            )}
          </Panel>
          <Panel
            head="内存与 Swap"
            sub={memState.kind === "value" ? `${humanBytes(latest?.memoryUsedBytes ?? 0)} / ${humanBytes(latest?.memoryTotalBytes ?? 0)}` : "可用内存与交换压力"}
            marker={memState.kind === "value" ? "已接入" : "未采集"}
          >
            {memState.kind === "value" ? (
              <>
                <div className="mon-donut-grid">
                  <Gauge pct={memState.value} color={memState.value > 85 ? C.red : C.orange} />
                  <div style={{ minWidth: 140, flex: 1 }}>
                    <Cap label="内存使用率" used={memState.value} color={C.green} />
                    <Cap
                      label="Swap 使用率"
                      used={swapState.kind === "value" ? swapState.value : 0}
                      color={C.orange}
                    />
                  </div>
                </div>
                {memSeries.length >= 2 && (
                  <div className="mon-mem-trend mon-host-trend">
                    <div className="mon-host-trend-head">
                      <span>内存使用率趋势</span>
                      <b>
                        {Math.min(...memSeries).toFixed(2)} –{" "}
                        {Math.max(...memSeries).toFixed(2)}%
                      </b>
                    </div>
                    <Spark vals={memSeries} color={C.aqua} />
                  </div>
                )}
              </>
            ) : (
              <PanelEmpty state={memState} need={1} have={0} />
            )}
          </Panel>
          <Panel
            head="磁盘 I/O"
            sub={
              diskState.kind === "value"
                ? `读 ${mbpsLabel(latest?.diskReadBytesPerSecond)} · 写 ${mbpsLabel(latest?.diskWriteBytesPerSecond)}`
                : diskAwaitingBaseline
                  ? `${latest?.diskDeviceCount} 块物理盘 · 需两次采样计算差分`
                  : "物理磁盘读／写吞吐"
            }
            marker={
              diskState.kind === "value"
                ? "已接入"
                : diskAwaitingBaseline
                  ? "待基线"
                  : "未采集"
            }
          >
            {diskRead.length >= 2 || diskWrite.length >= 2 ? (
              <>
                <LineSvg
                  specs={[
                    { label: "读 MB/s", color: C.blue, vals: diskRead },
                    { label: "写 MB/s", color: C.orange, vals: diskWrite },
                  ]}
                  hint={rangeHint}
                />
                <div className="mon-disk-foot">
                  IOPS 读 {fmtNum(latest?.diskReadIops)} · 写 {fmtNum(latest?.diskWriteIops)}
                  {" · "}磁盘利用率{" "}
                  {latest?.diskUtilPercent != null ? `${latest.diskUtilPercent}%` : "—"}
                  {latest?.diskDeviceCount != null
                    ? ` · ${latest.diskDeviceCount} 块物理盘`
                    : ""}
                </div>
              </>
            ) : (
              <PanelEmpty
                state={
                  hostCollectorStale
                    ? {
                        kind: "empty",
                        reason: "本地服务未上报磁盘指标：重启工作台加载最新采集器",
                      }
                    : diskAwaitingBaseline
                      ? { kind: "baseline" }
                      : diskState
                }
                need={2}
                have={Math.max(diskRead.length, diskWrite.length)}
              />
            )}
          </Panel>
          <Panel
            head="主机信息"
            sub={
              latest?.hostMetrics === "VALID"
                ? "来自主机采集器"
                : latest?.hostMetrics === "FAILED"
                  ? "采集失败"
                  : "需主机采集器"
            }
            marker={
              latest?.hostMetrics === "VALID"
                ? "已接入"
                : latest?.hostMetrics === "FAILED"
                  ? "失败"
                  : "未采集"
            }
          >
            {latest?.hostMetrics === "VALID" ? (
              <div className="mon-host-facts">
                <div>
                  <span>运行时长</span>
                  <b>
                    {latest?.hostUptimeSeconds != null
                      ? `${Math.floor(latest.hostUptimeSeconds / 3600)} 小时`
                      : "—"}
                  </b>
                </div>
                <div>
                  <span>负载 5m / 15m</span>
                  <b>
                    {latest?.loadAverage5m ?? "—"} / {latest?.loadAverage15m ?? "—"}
                  </b>
                </div>
                <div>
                  <span>CPU 核数</span>
                  <b>{latest?.cpuCount != null ? `${latest.cpuCount} 核` : "—"}</b>
                </div>
                <div>
                  <span>Swap</span>
                  <b>
                    {latest?.swapUsagePercent != null
                      ? `${latest.swapUsagePercent}%`
                      : "—"}
                  </b>
                </div>
                <div>
                  <span>文件系统</span>
                  <b>
                    {latest?.fsMount ?? "—"}
                    {latest?.fsUsagePercent != null ? ` · 已用 ${latest.fsUsagePercent}%` : ""}
                  </b>
                </div>
                <div>
                  <span>物理磁盘</span>
                  <b>
                    {latest?.diskDeviceCount != null
                      ? `${latest.diskDeviceCount} 块（整盘聚合）`
                      : "—"}
                  </b>
                </div>
                <div className="mon-host-trend">
                  <div className="mon-host-trend-head">
                    <span>负载 1m 趋势</span>
                    <b>
                      {loadSeries.length >= 2
                        ? `${Math.min(...loadSeries).toFixed(2)} – ${Math.max(...loadSeries).toFixed(2)}`
                        : ""}
                    </b>
                  </div>
                  {loadSeries.length >= 2 ? (
                    <Spark vals={loadSeries} color={C.violet} />
                  ) : (
                    <i>需两个采样点</i>
                  )}
                </div>
              </div>
            ) : (
              <PanelEmpty state={memState} need={1} have={0} />
            )}
          </Panel>
          <div className="mon-host-process">
            <Panel
              head="进程 Top 6"
              sub={
                processes.length
                  ? `${latest?.processCount ?? "—"} 个进程 · 按 CPU 排序 · ps 生命周期均值`
                  : "需主机采集器读取进程列表"
              }
              marker={processes.length ? "已接入" : "未采集"}
            >
              {processes.length ? (
                <>
                  <table className="mon-proc-table">
                    <colgroup>
                      <col className="c-name" />
                      <col className="c-pid" />
                      <col className="c-cpu" />
                      <col className="c-mem" />
                      <col className="c-rss" />
                    </colgroup>
                    <thead>
                      <tr>
                        <th>进程</th>
                        <th className="num">PID</th>
                        <th>CPU 使用率</th>
                        <th>内存占比</th>
                        <th className="num">常驻内存</th>
                      </tr>
                    </thead>
                    <tbody>
                      {processes.map((proc) => (
                        <tr key={`${proc.pid}-${proc.name}`}>
                          <td>
                            <span className="mon-proc-name" title={proc.name}>
                              {proc.name}
                            </span>
                          </td>
                          <td className="num mono">{proc.pid}</td>
                          <td>
                            <span className="mon-proc-meter">
                              <span className="track">
                                <i
                                  style={{
                                    width: `${Math.min(100, (proc.cpuPercent / processCpuScale) * 100)}%`,
                                    background: C.blue,
                                  }}
                                />
                              </span>
                              <b>{proc.cpuPercent.toFixed(1)}%</b>
                            </span>
                          </td>
                          <td>
                            <span className="mon-proc-meter">
                              <span className="track">
                                <i
                                  style={{
                                    width: `${Math.min(100, proc.memPercent)}%`,
                                    background: C.aqua,
                                  }}
                                />
                              </span>
                              <b>{proc.memPercent.toFixed(1)}%</b>
                            </span>
                          </td>
                          <td className="num">{humanBytes(proc.rssBytes)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <div className="mon-disk-foot">
                    ps 的 %CPU 是进程生命周期均值，不是瞬时占用；需要瞬时值应接入 pidstat 或采集代理。
                    进程名来自内核 comm，超过 15 个字符会被截断。
                  </div>
                </>
              ) : (
                <PanelEmpty
                  state={
                    hostCollectorStale
                      ? {
                          kind: "empty",
                          reason: "本地服务未上报进程指标：重启工作台加载最新采集器",
                        }
                      : processState
                  }
                  need={1}
                  have={0}
                />
              )}
            </Panel>
          </div>
        </div>
        <div className="mon-footer-note">
          主机指标通过 SSH 读取 /proc、/proc/diskstats 与 ps；在数据源编辑页勾选「采集服务器指标」并填写 SSH 凭据后即可采集。
          磁盘吞吐按整块物理盘聚合，排除分区与 dm/loop 虚拟设备，避免同一笔 I/O 被重复计数；
          未配置时如实显示"未配置"，绝不显示 0%——那会把"没测"伪装成"很闲"。
        </div>
      </Block>

      <Block id="objects" title="08 / 数据库对象与维护健康" note="死元组为估算值 · 不可视作膨胀证明；只告警不自动执行">
        <div className="mon-grid-2">
          <Panel head="死元组占比 Top 对象" sub="最小表规模门槛 1000 行 · 仅估算">
            {latest?.deadTupleTop && latest.deadTupleTop.length > 0 ? (
              latest.deadTupleTop.map((o) => (
                <Bar
                  key={o.object}
                  label={String(o.object)}
                  value={Math.round((o.deadRatio ?? 0) * 1000) / 10}
                  max={100}
                  color={(o.deadRatio ?? 0) > 0.2 ? C.orange : C.blue}
                  note="%"
                  onClick={() =>
                    setHint(`${o.object}｜死元组 ${o.deadTuples} / 活元组 ${o.liveTuples}（估算值）`)
                  }
                />
              ))
            ) : (
              <PanelEmpty state={{ kind: "empty", reason: "没有达到最小规模门槛的表" }} need={1} have={0} />
            )}
          </Panel>
          <Panel
            head="维护时效"
            sub="从未 VACUUM / ANALYZE 的表数 · 最近维护 Top 8"
          >
            <div className="mon-summary-stat">
              <span>
                从未 VACUUM：{latest?.neverVacuumed ?? "—"} / {latest?.userTables ?? "—"}
              </span>
              <span>从未 ANALYZE：{latest?.neverAnalyzed ?? "—"}</span>
            </div>
            {Array.isArray(latest?.maintenanceRecent) && latest!.maintenanceRecent!.length > 0 ? (
              <div className="mon-maint-list">
                {latest!.maintenanceRecent!.map((r) => (
                  <button
                    key={`${r.object}-${r.at}`}
                    type="button"
                    className="mon-maint-row"
                    title={`${r.object}｜最近一次维护：${r.kind ?? "—"}${
                      r.auto ? "（自动）" : "（手动）"
                    }｜完整时间 ${r.at ?? "—"}`}
                    onClick={() =>
                      setHint(
                        `${r.object}｜最近一次维护：${r.kind ?? "—"}${
                          r.auto ? "（自动）" : "（手动）"
                        }｜${fmtWhen(r.at)}`,
                      )
                    }
                  >
                    <span className="mon-maint-obj" title={r.object}>
                      {r.object}
                    </span>
                    <span className={`mon-tag ${r.auto ? "" : "good"}`}>
                      {r.kind ?? "—"}
                      {r.auto ? " · 自动" : " · 手动"}
                    </span>
                    <span className="mon-maint-time">{fmtWhen(r.at)}</span>
                  </button>
                ))}
              </div>
            ) : latest?.maintenanceRecent === undefined ? (
              <div className="mon-footer-note">
                当前样本未包含维护时间字段（旧版采集器写入）；点「刷新」重新采样一次即可显示。
              </div>
            ) : (
              <div className="mon-footer-note">
                暂无已维护的表：全部表的 last_vacuum / last_analyze 均为空，从未计数即总表数。
              </div>
            )}
            <div className="mon-footer-note">
              死元组与维护时间来自 pg_stat_user_tables 统计视图，是估算值；膨胀率需 pgstattuple 扩展逐表测量，
              本版本不提供膨胀率。
            </div>
          </Panel>
          <Panel head="XID 年龄 / 回卷风险" sub="基于 datfrozenxid 与 autovacuum_freeze_max_age">
            {latest?.xidBudgetRatio != null ? (
              <div style={{ display: "flex", alignItems: "center", gap: 20 }}>
                <Gauge pct={Math.min(100, latest.xidBudgetRatio * 100)} color={C.orange} />
                <div>
                  <strong>{(latest.xidBudgetRatio * 100).toFixed(1)}% 安全预算消耗</strong>
                  <p className="mon-sub">
                    当前 {latest.xidAge} / 上限 {latest.xidMaxAge}
                  </p>
                </div>
              </div>
            ) : (
              <PanelEmpty state={{ kind: "empty", reason: "未读到 datfrozenxid 年龄" }} need={1} have={0} />
            )}
          </Panel>
          <Panel
            head="对象大小变化"
            sub={`按表总大小排序 · 变化对比窗口起点${objectSizeRows.length ? ` · ${objectSizeRows.length} 张表` : ""}`}
          >
            {objectSizeRows.length > 0 ? (
              <>
                {objectSizeRows.map((r) => {
                  const maxBytes = objectSizeRows[0].bytes || 1;
                  const change =
                    r.delta == null
                      ? "—"
                      : `${r.delta >= 0 ? "+" : ""}${(r.delta * 100).toFixed(1)}%`;
                  return (
                    <button
                      key={r.name}
                      className="mon-bar-item"
                      type="button"
                      onClick={() =>
                        setHint(
                          `${r.name}｜当前 ${humanBytes(r.bytes)}｜较窗口起点 ${change}`,
                        )
                      }
                      title="点击查看对象大小明细"
                    >
                      <span className="mon-bar-label" title={r.name}>
                        {r.name}
                      </span>
                      <span className="mon-bar-track">
                        <i
                          className="mon-bar-fill"
                          style={{
                            display: "block",
                            width: `${Math.min(100, Math.round((r.bytes / maxBytes) * 100))}%`,
                            background: C.blue,
                          }}
                        />
                      </span>
                      <span className="mon-bar-val">
                        {humanBytes(r.bytes)} <small>({change})</small>
                      </span>
                    </button>
                  );
                })}
                <div className="mon-footer-note">
                  大小为 pg_total_relation_size（含索引与 TOAST）；变化对比当前加载窗口的首次采样，非精确增长率。
                </div>
              </>
            ) : (
              <PanelEmpty
                state={{ kind: "empty", reason: "暂无对象大小采样，等待下一次采集" }}
                need={1}
                have={0}
              />
            )}
          </Panel>
        </div>
      </Block>

      <Block id="backup" title="09 / 备份与恢复" note="仅能观测 WAL 归档链路 · 逻辑备份状态需外部系统接入">
        <div className="mon-grid-2">
          <Panel head="WAL 归档链路" sub="pg_stat_archiver" marker={latest?.archiveMode ? "已采集" : "未采集"}>
            <div className="mon-summary-stat">
              <span>archive_mode：{latest?.archiveMode ?? "—"}</span>
              <span>归档成功：{latest?.archivedCount ?? "—"} 次</span>
              <span>归档失败：{latest?.archiveFailures ?? "—"} 次</span>
            </div>
            {latest?.lastArchiveFailure && (
              <div className="mon-footer-note">最近失败时间：{latest.lastArchiveFailure}</div>
            )}
          </Panel>
          <Panel
            head="逻辑备份任务"
            sub={backupTimeline.length ? "按日执行记录 · 来自备份登记" : "尚无备份记录"}
            marker={backupTimeline.some((b) => b.total > 0) ? "已接入" : "未配置"}
          >
            <div className="mon-timeline">
              {(backupTimeline.length ? backupTimeline : Array.from({ length: 7 }, (_, i) => ({ day: `${i}`, total: 0, success: 0, failed: 0, running: 0 }))).map(
                (b) => {
                  const cls = b.failed > 0 ? "fail" : b.total === 0 ? "na" : "";
                  const glyph = b.failed > 0 ? "!" : b.total > 0 ? "✓" : "·";
                  const title =
                    b.total === 0
                      ? `${b.day}：无备份记录`
                      : `${b.day}：成功 ${b.success}、失败 ${b.failed}、进行中 ${b.running}`;
                  return (
                    <div
                      key={b.day}
                      className={`mon-time-point ${cls}`}
                      title={title}
                      onClick={() => setHint(title)}
                    >
                      {glyph}
                    </div>
                  );
                },
              )}
            </div>
            <div className="mon-chart-foot">
              <span>{backupTimeline.length ? backupTimeline[0].day.slice(5) : "7 天前"}</span>
              <span>当前</span>
            </div>
            <div className="mon-footer-note">
              {backupTimeline.some((b) => b.total > 0)
                ? "记录由备份作业或运维登记上报；无记录的天不计为备份成功。归档正常不等于备份可用。"
                : "尚无逻辑备份执行记录。归档链路正常不代表备份可用；请通过备份登记接口上报 pg_dump / 第三方备份结果。"}
            </div>
          </Panel>
        </div>
      </Block>

      <Block id="alerts" title="10 / 告警中心" note="趋势与分布来自 alert_event · 确认不等于恢复">
        <div className="mon-grid-2">
          <Panel
            head="最近 7 天告警趋势"
            sub={alerts.length > 0 ? "按日分级计数 · 来自平台告警事件" : "无事件 · 展示规则水位"}
          >
            {alerts.length > 0 ? (
              <AlertTrendRows alerts={alerts} onPick={setHint} />
            ) : (
              <AlertLevelRows levels={alertLevels} onPick={setHint} />
            )}
          </Panel>
          <Panel head="告警等级分布" sub="未恢复与已恢复合计">
            {alerts.length > 0 ? (
              <div className="mon-donut-grid">
                <Gauge pct={(openCount / Math.max(1, alerts.length)) * 100} color={C.red} />
                <div style={{ flex: 1 }}>
                  {(["critical", "warn", "info"] as const).map((lv) => {
                    const n = alerts.filter((a) => a.level === lv).length;
                    return (
                      <Cap
                        key={lv}
                        label={lv === "critical" ? "严重" : lv === "warn" ? "警告" : "提醒"}
                        used={(n / Math.max(1, alerts.length)) * 100}
                        color={lv === "critical" ? C.red : lv === "warn" ? C.orange : C.blue}
                        part={`${n} 条`}
                      />
                    );
                  })}
                </div>
              </div>
            ) : alertLevels.length > 0 ? (
              <div className="mon-donut-grid">
                <Gauge
                  pct={(alertLevels.filter((lv) => lv.breaching).length / alertLevels.length) * 100}
                  color={alertLevels.some((lv) => lv.breaching) ? C.red : C.green}
                  label="越线"
                />
                <div style={{ flex: 1 }}>
                  {(["critical", "warn"] as const).map((sev) => {
                    const group = alertLevels.filter((lv) => lv.severity === sev);
                    const n = group.filter((lv) => lv.breaching).length;
                    return (
                      <Cap
                        key={sev}
                        label={sev === "critical" ? "严重规则" : "警告规则"}
                        used={group.length ? (n / group.length) * 100 : 0}
                        color={sev === "critical" ? C.red : C.orange}
                        part={`${n}/${group.length} 越线`}
                      />
                    );
                  })}
                  <div className="mon-footer-note">无事件，展示规则越线占比（当前值 / 阈值）。</div>
                </div>
              </div>
            ) : (
              <PanelEmpty state={{ kind: "empty", reason: "暂无告警可统计" }} need={1} have={0} />
            )}
            <div className="mon-summary-stat">
              <span>去重：同一实例 + 规则只保留一条未恢复</span>
              <span>确认 ≠ 恢复</span>
            </div>
          </Panel>
        </div>
        <div className="mon-panel" style={{ marginTop: 13 }}>
          <div className="mon-panel-head">
            <div>
              <h3>告警事件</h3>
              <span>确认表示已知悉，恢复由指标回落自动判定</span>
            </div>
            <select value={only} onChange={(e) => setOnly(e.target.value)} aria-label="告警级别">
              {["全部", "critical", "warn", "info"].map((v) => (
                <option key={v} value={v}>
                  {v === "全部"
                    ? "全部"
                    : v === "critical"
                      ? "严重告警"
                      : v === "warn"
                        ? "警告告警"
                        : "提醒告警"}
                </option>
              ))}
            </select>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>时间</th>
                  <th>级别</th>
                  <th>规则 / 触发值</th>
                  <th>状态</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {filteredAlerts.map((a) => (
                  <tr key={a.id}>
                    <td>{String(a.createdAt ?? "").slice(5, 16).replace("T", " ")}</td>
                    <td>{levelTag(a.level)}</td>
                    <td>
                      {a.message}
                      <div style={{ color: "#a8a29e", fontSize: 10 }}>
                        {a.rule} · 触发值 {a.metricValue ?? "—"} / 阈值 {a.threshold ?? "—"}
                      </div>
                    </td>
                    <td>
                      <span className={`mon-tag ${a.status === "RESOLVED" ? "good" : "danger"}`}>
                        {a.status === "RESOLVED" ? "已恢复" : "活动中"}
                      </span>
                      {a.acknowledgedAt && (
                        <div style={{ color: "#a8a29e", fontSize: 10 }}>已确认</div>
                      )}
                      {a.silencedUntil && (
                        <div style={{ color: "#a8a29e", fontSize: 10 }}>已静默</div>
                      )}
                    </td>
                    <td style={{ whiteSpace: "nowrap" }}>
                      <button
                        type="button"
                        className="mon-btn"
                        onClick={() => setHint(`${a.rule}｜${a.message}｜阈值 ${a.threshold}`)}
                      >
                        详情
                      </button>{" "}
                      <button
                        type="button"
                        className="mon-btn"
                        disabled={a.status === "RESOLVED" || Boolean(a.acknowledgedAt)}
                        onClick={() => void onAcknowledge(a.id)}
                        title="确认只表示已知悉，不会把告警关闭"
                      >
                        确认
                      </button>
                    </td>
                  </tr>
                ))}
                {filteredAlerts.length === 0 && (
                  <tr>
                    <td colSpan={5}>该级别暂无告警事件</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </Block>

      <div className="mon-footer-note">
        <b>采集边界与上线约束：</b> 本视图完整搬运自工作台原型，所有指标和告警仅为模拟，用于验证图表布局和交互，不代表 HGDB 实际测量。实时指标需由 Spring Boot 采集器后台定期执行；统计计数器需保存采样快照并计算差分；HGDB V8/V9 的系统视图、权限和字段兼容性需要版本测试。主机资源及备份数据未接入时必须显示"未配置"，不能展示虚假健康值。真实告警需要阈值、持续时长、去重、滞回恢复和审计。
      </div>
    </div>
  );
});
