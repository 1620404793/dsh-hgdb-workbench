import React, { useMemo, useState } from "react";
import type { AasBucket, AasSeries } from "../monitorData.ts";

/**
 * AAS stacked area chart.
 *
 * <p>Ported from the reference platform's 性能洞察 chart, and kept hand-drawn for the same reason: every
 * other monitor graphic here is hand-written SVG, and one area chart does not justify pulling in a chart
 * library with its own visual language.
 *
 * <p>Three rules are deliberate:
 *
 * <ul>
 *   <li><b>Gaps are not zero.</b> Only buckets with sampled rounds exist in the series. A missing bucket
 *       breaks the area instead of being interpolated, so an outage looks like an outage.
 *   <li><b>AAS is active sessions only.</b> idle-in-transaction is drawn as a dashed line on its own axis
 *       when its scale is much larger; mixing it into the stack would inflate AAS and flatten everything
 *       else onto the baseline.
 *   <li><b>Nothing is invented.</b> With no classified samples the panel says why, and never draws a
 *       zero-height area that reads as "the instance was idle".
 * </ul>
 */

const CATEGORIES = [
  { key: "cpu", label: "CPU", color: "#f47421" },
  { key: "lock", label: "锁等待", color: "#E03E3E" },
  { key: "io", label: "IO", color: "#7C3AED" },
  { key: "mem", label: "内存/闩锁", color: "#0891B2" },
  { key: "client", label: "客户端", color: "#D97706" },
  { key: "ipc", label: "IPC", color: "#BE185D" },
  { key: "timeout", label: "超时", color: "#0F766E" },
  { key: "extension", label: "扩展", color: "#A16207" },
  { key: "other", label: "其他", color: "#6B7280" },
] as const;

const IDLE_COLOR = "#9CA3AF";
const GRID = "#e8e7e3";
const INK = "#1c1917";
const INK2 = "#6b6a67";
const INK3 = "#a8a29e";

const W = 960;
const H = 300;
const PAD_L = 46;
/** Right gutter holds the idle-in-transaction axis and its vertical title when the axes are split. */
const PAD_R = 46;
const PAD_T = 16;
const PAD_B = 30;
const PLOT_W = W - PAD_L - PAD_R;
const PLOT_H = H - PAD_T - PAD_B;

/** Candidate upper bounds, denser than pure powers so a peak of 4.2 becomes 5, not 8. */
const NICE = [
  1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32, 40, 48, 64, 80, 100, 120, 160,
  200,
];

function niceMax(value: number): number {
  if (!(value > 0)) return 0;
  return NICE.find((step) => step >= value * 1.05) ?? Math.ceil(value * 1.05);
}

function valueOf(
  row: AasBucket,
  key: (typeof CATEGORIES)[number]["key"],
): number {
  const n = Number(row[key]);
  return Number.isFinite(n) ? n : 0;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function fmtBucket(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.valueOf())) return iso;
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function fmtAxisTime(iso: string, spanMs: number): string {
  const d = new Date(iso);
  if (Number.isNaN(d.valueOf())) return "";
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return spanMs > 36 * 3600 * 1000
    ? `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`
    : hm;
}

function fmtNum(v: unknown): string {
  const n = Number(v ?? 0);
  return n >= 100 ? n.toFixed(0) : n.toFixed(2).replace(/\.?0+$/, "");
}

interface Point {
  row: AasBucket;
  x: number;
}

interface Layout {
  points: Point[];
  segments: Point[][];
  layers: Array<{ id: string; color: string; d: string }>;
  idleSegments: Point[][];
  singlePoints: Point[];
  yTicks: number[];
  idleTicks: number[];
  xTicks: Array<{ x: number; label: string }>;
  axisMax: number;
  idleMax: number;
  splitIdle: boolean;
}

export function AasChart({
  data,
  loading = false,
}: {
  data: AasSeries | null;
  loading?: boolean;
}) {
  const [hover, setHover] = useState<number | null>(null);

  const rows = useMemo<AasBucket[]>(
    () => (data && Array.isArray(data.series) ? data.series : []),
    [data],
  );

  const layout = useMemo<Layout>(() => {
    const startMs = Date.parse(data?.windowStart ?? "");
    const endMs = Date.parse(data?.windowEnd ?? "");
    const totalMs = endMs - startMs;
    const validWindow = Number.isFinite(totalMs) && totalMs > 0;
    const bucketMs = Math.max(1, Number(data?.bucketSeconds ?? 60)) * 1000;

    const points: Point[] = rows.map((row) => {
      const at = Date.parse(row.bucket);
      const ratio = validWindow ? (at - startMs) / totalMs : 0;
      const clamped = Number.isFinite(ratio)
        ? Math.max(0, Math.min(1, ratio))
        : 0;
      return { row, x: PAD_L + clamped * PLOT_W };
    });

    // Consecutive buckets only; a missing bucket ends the segment so the area cannot bridge a gap.
    const segments: Point[][] = [];
    let previous: number | null = null;
    for (const point of points) {
      const at = Date.parse(point.row.bucket);
      if (!Number.isFinite(at)) continue;
      if (
        previous == null ||
        at <= previous ||
        at - previous > bucketMs * 1.5
      ) {
        segments.push([]);
      }
      segments[segments.length - 1].push(point);
      previous = at;
    }

    let aasPeak = 0;
    let idlePeak = 0;
    for (const row of rows) {
      let total = 0;
      for (const category of CATEGORIES) total += valueOf(row, category.key);
      aasPeak = Math.max(aasPeak, total);
      if (row.idleInTx != null && Number.isFinite(Number(row.idleInTx))) {
        idlePeak = Math.max(idlePeak, Number(row.idleInTx));
      }
    }
    const axisMax = niceMax(aasPeak) || 1;
    const idleMax = niceMax(idlePeak);
    // Two quantities an order of magnitude apart cannot share one axis without flattening the stack.
    const splitIdle = idleMax > 0 && idleMax > axisMax * 1.2;

    const yAt = (v: number): number =>
      PAD_T + (1 - Math.max(0, Math.min(1, v / axisMax))) * PLOT_H;
    const yIdle = (v: number): number =>
      splitIdle
        ? PAD_T + (1 - Math.max(0, Math.min(1, v / (idleMax || 1)))) * PLOT_H
        : yAt(v);

    const layers = segments.flatMap((segment, segmentIndex) => {
      const cumulative = segment.map((point) => {
        let sum = 0;
        const stacked = [0];
        for (const category of CATEGORIES) {
          sum += valueOf(point.row, category.key);
          stacked.push(sum);
        }
        return stacked;
      });
      return CATEGORIES.map((category, index) => {
        const lower = cumulative.map(
          (stack, i) =>
            `${i ? "L" : "M"} ${segment[i].x.toFixed(2)} ${yAt(stack[index]).toFixed(2)}`,
        );
        const upper = cumulative
          .map(
            (stack, i) =>
              `L ${segment[i].x.toFixed(2)} ${yAt(stack[index + 1]).toFixed(2)}`,
          )
          .reverse();
        return {
          id: `${category.key}-${segmentIndex}`,
          color: category.color,
          d: [...lower, ...upper, "Z"].join(" "),
        };
      });
    });

    // The idle line breaks on a null just like the area breaks on a missing bucket: unknown is not zero.
    const idleSegments: Point[][] = [];
    let idleRun: Point[] = [];
    for (const point of points) {
      if (
        point.row.idleInTx == null ||
        !Number.isFinite(Number(point.row.idleInTx))
      ) {
        if (idleRun.length) idleSegments.push(idleRun);
        idleRun = [];
      } else {
        idleRun.push(point);
      }
    }
    if (idleRun.length) idleSegments.push(idleRun);

    const yTicks: number[] = [];
    const step =
      [1, 2, 3, 5, 10, 20, 40, 50, 100, 200].find((s) => axisMax / s <= 6) ??
      Math.ceil(axisMax / 6);
    for (let tick = 0; tick <= axisMax + 0.001; tick += step)
      yTicks.push(Math.round(tick * 100) / 100);

    const idleTicks = splitIdle
      ? [0, idleMax / 2, idleMax].map((v) => Math.round(v * 10) / 10)
      : [];

    const xTicks: Array<{ x: number; label: string }> = [];
    if (points.length) {
      const stride = Math.max(
        1,
        Math.floor(points.length / Math.min(8, points.length)),
      );
      for (let i = 0; i < points.length; i += stride) {
        xTicks.push({
          x: points[i].x,
          label: fmtAxisTime(points[i].row.bucket, totalMs),
        });
      }
    }

    return {
      points,
      segments,
      layers,
      idleSegments,
      singlePoints: segments
        .filter((segment) => segment.length === 1)
        .map((segment) => segment[0]),
      yTicks,
      idleTicks,
      xTicks,
      axisMax,
      idleMax,
      splitIdle,
    };
  }, [rows, data?.windowStart, data?.windowEnd, data?.bucketSeconds]);

  if (!data) {
    return (
      <div className="mon-aas-empty">
        {loading ? "正在读取 AAS…" : "暂无 AAS 数据：请先在本页执行一次采样。"}
      </div>
    );
  }

  if (!rows.length) {
    const message =
      data.status === "NO_CLASSIFIED_SAMPLES"
        ? `该时间窗内 ${data.legacySamples} 条有效采样没有等待分类（写于 AAS 上线前，或 pg_stat_activity 不可读）；点击「刷新」采样一次，仍为空则需检查统计权限。`
        : data.source === "ROLLUP"
          ? "该时间窗没有 AAS 小时聚合；升级前的 rollup 桶不含 AAS，需等新采样写入后累积。"
          : "该时间窗没有有效采样，无法计算 AAS；请确认监控开关已开启并已产生采样。";
    return <div className="mon-aas-empty">{message}</div>;
  }

  const peak =
    data.peak?.aas ?? Math.max(...rows.map((r) => Number(r.aas ?? 0)));
  const average =
    rows.reduce((sum, r) => sum + Number(r.aas ?? 0), 0) / rows.length;
  // An all-zero window is a measured result, not missing data. With every bucket at zero the stacked
  // areas collapse to an invisible line at the axis, which reads as a broken chart; state it instead.
  const zeroWindow = rows.length > 0 && peak <= 0;
  const bucketLabel =
    data.bucketSeconds >= 3600
      ? `${data.bucketSeconds / 3600} 小时`
      : data.bucketSeconds >= 60
        ? `${Math.round(data.bucketSeconds / 60)} 分钟`
        : `${data.bucketSeconds} 秒`;

  const yAt = (v: number): number =>
    PAD_T + (1 - Math.max(0, Math.min(1, v / layout.axisMax))) * PLOT_H;
  const yIdle = (v: number): number =>
    layout.splitIdle
      ? PAD_T +
        (1 - Math.max(0, Math.min(1, v / (layout.idleMax || 1)))) * PLOT_H
      : yAt(v);

  const hoverPoint = hover == null ? null : (layout.points[hover] ?? null);

  function onMove(event: React.MouseEvent<SVGSVGElement>) {
    if (!layout.points.length) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const scale = rect.width / W || 1;
    const vx = (event.clientX - rect.left) / scale;
    let best = 0;
    let bestDistance = Number.POSITIVE_INFINITY;
    layout.points.forEach((point, index) => {
      const distance = Math.abs(point.x - vx);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = index;
      }
    });
    setHover(best);
  }

  const leftPercent = hoverPoint
    ? Math.max(6, Math.min(94, (hoverPoint.x / W) * 100))
    : 0;

  return (
    <div className="mon-aas">
      <div className="mon-aas-head">
        <div className="mon-aas-stats">
          <span>
            峰值 <b>{fmtNum(peak)}</b>
          </span>
          <span>
            均值 <b>{fmtNum(average)}</b>
          </span>
          <span>
            {rows.length} 个桶 · 桶宽 {bucketLabel}
          </span>
        </div>
        <div className="mon-aas-legend">
          {CATEGORIES.map((category) => (
            <span key={category.key}>
              <i style={{ background: category.color }} />
              {category.label}
            </span>
          ))}
          <span>
            <i className="line" style={{ background: IDLE_COLOR }} />
            idle in transaction
          </span>
        </div>
      </div>

      {zeroWindow && (
        <div className="mon-aas-zero" role="status">
          窗口内 {data.usableSamples} 轮采样均未捕获活跃会话（AAS=0）：实例空闲，
          或负载未落在采样点。有业务负载时本图出现堆叠色带。
        </div>
      )}

      <div className="mon-aas-plot">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="mon-aas-chart"
          role="img"
          aria-label="AAS 平均活跃会话按等待类别堆叠趋势图"
          onMouseMove={onMove}
          onMouseLeave={() => setHover(null)}
        >
          {layout.yTicks.map((tick) => (
            <g key={`y-${tick}`}>
              <line
                x1={PAD_L}
                y1={yAt(tick)}
                x2={W - PAD_R}
                y2={yAt(tick)}
                stroke={GRID}
                strokeWidth="1"
              />
              <text
                x={PAD_L - 8}
                y={yAt(tick) + 4}
                textAnchor="end"
                fontSize="11"
                fill={INK3}
              >
                {tick}
              </text>
            </g>
          ))}

          {zeroWindow && (
            <line
              x1={PAD_L}
              y1={yAt(0)}
              x2={W - PAD_R}
              y2={yAt(0)}
              stroke={INK2}
              strokeWidth="1.2"
              strokeDasharray="5 4"
            />
          )}

          {layout.splitIdle && (
            <g>
              <line
                x1={W - PAD_R}
                y1={PAD_T}
                x2={W - PAD_R}
                y2={PAD_T + PLOT_H}
                stroke={GRID}
              />
              {layout.idleTicks.map((tick, index) => (
                <text
                  key={`iy-${index}`}
                  x={W - PAD_R + 8}
                  y={yIdle(tick) + 4}
                  fontSize="11"
                  fill={INK3}
                >
                  {tick}
                </text>
              ))}
            </g>
          )}

          {layout.layers.map((layer) => (
            <path
              key={layer.id}
              d={layer.d}
              fill={layer.color}
              opacity="0.72"
            />
          ))}

          {layout.singlePoints.map((point) => (
            <circle
              key={point.row.bucket}
              cx={point.x}
              cy={yAt(Number(point.row.aas ?? 0))}
              r="3"
              fill={INK}
            />
          ))}

          {layout.idleSegments.map((segment, index) => (
            <path
              key={`idle-${index}`}
              d={segment
                .map(
                  (point, i) =>
                    `${i ? "L" : "M"} ${point.x.toFixed(2)} ${yIdle(Number(point.row.idleInTx ?? 0)).toFixed(2)}`,
                )
                .join(" ")}
              fill="none"
              stroke={IDLE_COLOR}
              strokeWidth="1.5"
              strokeDasharray="4 3"
            />
          ))}

          {layout.xTicks.map((tick, index) => (
            <g key={`x-${index}`}>
              <line
                x1={tick.x}
                y1={PAD_T + PLOT_H}
                x2={tick.x}
                y2={PAD_T + PLOT_H + 4}
                stroke={INK3}
                strokeWidth="1"
              />
              <text
                x={tick.x}
                y={H - 10}
                textAnchor="middle"
                fontSize="11"
                fill={INK3}
              >
                {tick.label}
              </text>
            </g>
          ))}

          {hoverPoint && (
            <g>
              <line
                x1={hoverPoint.x}
                y1={PAD_T}
                x2={hoverPoint.x}
                y2={PAD_T + PLOT_H}
                stroke={INK2}
                strokeWidth="1"
                strokeDasharray="3 3"
              />
              <circle
                cx={hoverPoint.x}
                cy={yAt(Number(hoverPoint.row.aas ?? 0))}
                r="3"
                fill={INK}
              />
            </g>
          )}
        </svg>

        {hoverPoint && (
          <div
            className="mon-aas-tip"
            style={{ left: `${leftPercent}%` }}
            role="status"
          >
            <div className="mon-aas-tip-time">
              {fmtBucket(hoverPoint.row.bucket)}
            </div>
            <div className="mon-aas-tip-aas">
              AAS <b>{fmtNum(hoverPoint.row.aas)}</b>
            </div>
            {CATEGORIES.map((category) => (
              <div key={category.key} className="mon-aas-tip-row">
                <i style={{ background: category.color }} />
                <span>{category.label}</span>
                <b>{fmtNum(hoverPoint.row[category.key])}</b>
              </div>
            ))}
            <div className="mon-aas-tip-row">
              <i style={{ background: IDLE_COLOR }} />
              <span>idle in tx</span>
              <b>
                {hoverPoint.row.idleInTx == null
                  ? "—"
                  : fmtNum(hoverPoint.row.idleInTx)}
              </b>
            </div>
            <div className="mon-aas-tip-foot">
              {hoverPoint.row.rounds} 轮采样 · 桶宽 {bucketLabel}
            </div>
          </div>
        )}
      </div>

      <div className="mon-chart-foot">
        <span>
          口径：AAS = 桶内活跃会话数均值；分母是实际采样轮次（
          {data.usableSamples} 轮），缺桶不补零， idle in transaction 不计入堆叠
        </span>
        <span>
          {data.source === "ROLLUP"
            ? "来源：小时聚合（该小时有效采样均值）"
            : `来源：原始采样 · ${bucketLabel}分桶`}
        </span>
      </div>
    </div>
  );
}
