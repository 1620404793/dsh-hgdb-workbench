import React, { useEffect, useRef, useState } from "react";
import * as echarts from "echarts";

/** Harmonious palette shared by the overview charts. */
export const CHART_PALETTE = [
  "#f47421",
  "#3d3935",
  "#c2410c",
  "#f9b98a",
  "#b45309",
  "#d9534a",
  "#4c9a6a",
];
export const CHART_OK = "#4c9a6a";
export const CHART_RISK = "#d9534a";

/**
 * Generic ECharts host. Uses the SVG renderer so the chart also initialises in
 * jsdom tests, disables animation for stability, and resizes with its container.
 */
export function EChart({
  option,
  height = 260,
}: {
  option: echarts.EChartsOption;
  height?: number;
}) {
  const host = useRef<HTMLDivElement>(null);
  const chart = useRef<echarts.ECharts | null>(null);
  // 高度跟着容器宽度走：宽屏保持设计高度，窄屏按比例压低，避免小窗口里图表占满一屏。
  const [boxHeight, setBoxHeight] = useState(height);
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const instance = echarts.init(el, undefined, { renderer: "svg" });
    chart.current = instance;
    const fit = () => {
      const width = el.clientWidth;
      if (width > 0) {
        const scaled = Math.round(Math.min(height, Math.max(160, width * 0.62)));
        setBoxHeight((current) => (current === scaled ? current : scaled));
      }
      instance.resize();
    };
    fit();
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(fit);
      observer.observe(el);
    } else {
      window.addEventListener("resize", fit);
    }
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", fit);
      instance.dispose();
      chart.current = null;
    };
  }, [height]);
  useEffect(() => {
    chart.current?.setOption({ animation: false, ...option });
  }, [option]);
  return <div ref={host} className="ov-echart" style={{ height: boxHeight }} />;
}

/** Donut pie with a bottom legend; renders an honest empty state when there is no data. */
export function DonutChart({
  data,
  colors,
  emptyText = "暂无数据",
}: {
  // color 用于按状态语义着色（成功绿 / 失败红），缺省时退回共享调色板。
  data: { name: string; value: number; color?: string }[];
  colors?: string[];
  emptyText?: string;
}) {
  if (!data.length)
    return <div className="ov-chart-empty">{emptyText}</div>;
  const option: echarts.EChartsOption = {
    animation: false,
    color: colors ?? CHART_PALETTE,
    tooltip: { trigger: "item" },
    legend: {
      bottom: 0,
      left: "center",
      itemWidth: 10,
      itemHeight: 10,
      textStyle: { fontSize: 11 },
    },
    series: [
      {
        type: "pie",
        radius: ["42%", "66%"],
        center: ["50%", "42%"],
        avoidLabelOverlap: true,
        label: { formatter: "{b} {c}", fontSize: 11 },
        data: data.map((item) => ({
          name: item.name,
          value: item.value,
          itemStyle: item.color ? { color: item.color } : undefined,
        })),
      },
    ],
  };
  return <EChart option={option} height={260} />;
}

/** Vertical bar chart over named categories; honest empty state when no data. */
export function BarChart({
  data,
  color,
  unit = "",
  emptyText = "暂无数据",
}: {
  data: { name: string; value: number }[];
  color?: string;
  unit?: string;
  emptyText?: string;
}) {
  if (!data.length)
    return <div className="ov-chart-empty">{emptyText}</div>;
  const option: echarts.EChartsOption = {
    animation: false,
    grid: { left: 36, right: 16, top: 26, bottom: 42, containLabel: true },
    tooltip: { trigger: "axis" },
    xAxis: {
      type: "category",
      data: data.map((item) => item.name),
      axisLabel: {
        interval: 0,
        rotate: data.length > 4 ? 20 : 0,
        fontSize: 11,
      },
    },
    yAxis: { type: "value", minInterval: 1 },
    series: [
      {
        type: "bar",
        barMaxWidth: 26,
        itemStyle: { color: color ?? CHART_PALETTE[0], borderRadius: [4, 4, 0, 0] },
        label: {
          show: true,
          position: "top",
          formatter: unit ? `{c}${unit}` : "{c}",
          fontSize: 11,
        },
        data: data.map((item) => item.value),
      },
    ],
  };
  return <EChart option={option} height={260} />;
}

/**
 * Horizontal ranking bars rendered as plain DOM rather than a chart.
 *
 * <p>A single category in ECharts collapses to a hairline bar and still draws a full axis,
 * which is what made the datasource cards look broken. A CSS track always renders a readable
 * bar, has no grid or axis to leak into the card, and lets the label ellipsize while the
 * {@code title} keeps the full datasource name.
 */
export function HBarChart({
  data,
  color,
  emptyText = "暂无数据",
  sort = true,
}: {
  data: { name: string; value: number; color?: string }[];
  color?: string;
  emptyText?: string;
  sort?: boolean;
}) {
  if (!data.length) return <div className="ov-chart-empty">{emptyText}</div>;
  const rows = sort ? [...data].sort((a, b) => b.value - a.value) : [...data];
  // 刻度以当前最大值为基准；全为 0 时不放大任何条，避免制造不存在的比例。
  const max = Math.max(...rows.map((item) => item.value), 1);
  return (
    <div className="ov-rank" role="list">
      {rows.map((item, index) => {
        // 非零值至少保留 2% 宽度，极小值也能看见，但 0 仍然是 0。
        const width = item.value > 0 ? Math.max(2, (item.value / max) * 100) : 0;
        return (
          <div
            className="ov-rank-row"
            role="listitem"
            key={`${item.name}-${index}`}
            title={`${item.name}：${item.value}`}
          >
            <span className="ov-rank-name">{item.name}</span>
            <span className="ov-rank-track" aria-hidden="true">
              <span
                className="ov-rank-fill"
                style={{
                  width: `${width}%`,
                  background: item.color ?? color ?? CHART_PALETTE[0],
                }}
              />
            </span>
            <span className="ov-rank-value">{item.value}</span>
          </div>
        );
      })}
    </div>
  );
}

/**
 * 环形构成图：SVG 环 + 右侧图例，整块在卡片内水平垂直居中。
 *
 * <p>环用 {@code stroke-dasharray} 按百分比切段（{@code pathLength=100}），扇区之间留
 * 1.2° 白缝：两个类别取到同一调色板颜色时仍能看出边界，只有一个扇区时不留缝，
 * 避免环上出现一条莫名的缺口。图例只列真实行（含 0 值），数值与总计同源。
 */
export function DonutBreakdown({
  data,
  centerLabel,
  emptyText = "暂无数据",
}: {
  data: { name: string; value: number; color?: string }[];
  centerLabel: string;
  emptyText?: string;
}) {
  const total = data.reduce((sum, item) => sum + Math.max(0, item.value), 0);
  if (!data.length || total <= 0)
    return <div className="ov-chart-empty ov-donut-empty">{emptyText}</div>;
  const rows = [...data].sort((a, b) => b.value - a.value);
  const filled = rows.filter((item) => item.value > 0);
  // 颜色只在这里算一次：零值行也要有稳定颜色，否则图例点会跟着排序位置变色。
  const colorOf = (item: { name: string; color?: string }, index: number) =>
    item.color ??
    CHART_PALETTE[
      (filled.findIndex((row) => row.name === item.name) >= 0
        ? filled.findIndex((row) => row.name === item.name)
        : index) % CHART_PALETTE.length
    ];
  // 1.2° 换算到 pathLength=100 上约 0.33；只有一段时不留缝。
  const gap = filled.length > 1 ? 0.33 : 0;
  let cursor = 0;
  const arcs = filled.map((item, index) => {
    const span = (item.value / total) * 100;
    const arc = {
      key: item.name,
      color: colorOf(item, index),
      // 极小值也保留 0.4 的可见长度，但不去夸大成看起来更大的比例。
      length: Math.max(span - gap, 0.4),
      offset: -cursor,
    };
    cursor += span;
    return arc;
  });
  return (
    <div
      className="ov-donut-stat"
      role="group"
      aria-label={`${centerLabel}合计 ${total}`}
    >
      <div className="ov-donut-ring">
        <svg className="ov-donut-svg" viewBox="0 0 168 168" aria-hidden="true">
          <g transform="rotate(-90 84 84)">
            {arcs.map((arc) => (
              <circle
                key={arc.key}
                cx="84"
                cy="84"
                r="66"
                fill="none"
                stroke={arc.color}
                strokeWidth="30"
                pathLength={100}
                strokeDasharray={`${arc.length} ${100 - arc.length}`}
                strokeDashoffset={arc.offset}
              />
            ))}
          </g>
        </svg>
      </div>
      <ul className="ov-donut-legend">
        {rows.map((item, index) => {
          const pct = (item.value / total) * 100;
          const pctText =
            item.value === 0 ? "0%" : pct < 1 ? "<1%" : `${Math.round(pct)}%`;
          return (
            <li
              key={item.name}
              className={item.value === 0 ? "is-zero" : undefined}
              title={`${item.name}：${item.value}（${pctText}）`}
            >
              <i
                className="ov-donut-dot"
                style={{ background: colorOf(item, index) }}
              />
              <span className="ov-donut-name">{item.name}</span>
              <span className="ov-donut-value">{item.value}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * Radar for 0-100 platform health ratios. Axes without a sample are dropped instead of being
 * plotted as 0, and fewer than three remaining axes falls back to an explicit empty state:
 * a two-axis radar is just a line and would misrepresent the data.
 */
export function RadarHealthChart({
  axes,
  note,
}: {
  axes: { label: string; value: number | null }[];
  note?: string;
}) {
  const valid = axes.filter(
    (axis): axis is { label: string; value: number } => typeof axis.value === "number",
  );
  const missing = axes.filter((axis) => typeof axis.value !== "number").map((axis) => axis.label);
  if (valid.length < 3)
    return (
      <div className="ov-chart-empty ov-radar-empty">
        有效指标不足 3 个
        {missing.length ? `（${missing.join("、")}无样本，不参与绘制）` : ""}
      </div>
    );
  const n = valid.length;
  const cx = 170;
  const cy = 120;
  const radius = 78;
  const labelRadius = 100;
  const vertex = (index: number, ratio: number): [number, number] => {
    const angle = ((-90 + (index * 360) / n) * Math.PI) / 180;
    return [cx + Math.cos(angle) * radius * ratio, cy + Math.sin(angle) * radius * ratio];
  };
  const ring = (ratio: number) =>
    Array.from({ length: n }, (_, index) => vertex(index, ratio).join(",")).join(" ");
  const dataPoints = valid.map((axis, index) =>
    vertex(index, Math.max(0, Math.min(100, axis.value)) / 100),
  );
  const labelPoint = (index: number): [number, number] => {
    const angle = ((-90 + (index * 360) / n) * Math.PI) / 180;
    return [cx + Math.cos(angle) * labelRadius, cy + Math.sin(angle) * labelRadius];
  };
  return (
    <div className="ov-radar-wrap">
      <svg
        className="ov-radar"
        viewBox="0 0 340 240"
        role="img"
        aria-label={valid.map((axis) => `${axis.label} ${Math.round(axis.value)}%`).join("，")}
      >
        {[0.25, 0.5, 0.75, 1].map((ratio) => (
          <polygon
            key={ratio}
            points={ring(ratio)}
            fill={ratio === 1 ? "#faf9f7" : "none"}
            stroke="#e8e7e3"
            strokeWidth={1}
          />
        ))}
        {valid.map((_, index) => {
          const [x, y] = vertex(index, 1);
          return (
            <line key={index} x1={cx} y1={cy} x2={x} y2={y} stroke="#e8e7e3" strokeWidth={1} />
          );
        })}
        <polygon
          points={dataPoints.map((point) => point.join(",")).join(" ")}
          fill={CHART_PALETTE[0]}
          fillOpacity={0.16}
          stroke={CHART_PALETTE[0]}
          strokeWidth={2}
          strokeLinejoin="round"
        />
        {dataPoints.map((point, index) => (
          <circle
            key={index}
            cx={point[0]}
            cy={point[1]}
            r={4}
            fill="#fff"
            stroke={valid[index].value < 50 ? CHART_RISK : CHART_PALETTE[0]}
            strokeWidth={2}
          />
        ))}
        {valid.map((axis, index) => {
          const [x, y] = labelPoint(index);
          const anchor = x < cx - 8 ? "end" : x > cx + 8 ? "start" : "middle";
          return (
            <text key={axis.label} x={x} y={y} textAnchor={anchor} fontSize={12} fill="#6b6a67">
              <tspan x={x}>{axis.label}</tspan>
              <tspan
                x={x}
                dy={17}
                fontSize={15}
                fontWeight={600}
                fill={axis.value < 50 ? CHART_RISK : "#1c1917"}
              >
                {Math.round(axis.value)}%
              </tspan>
            </text>
          );
        })}
      </svg>
      {note ? <p className="ov-radar-note">{note}</p> : null}
    </div>
  );
}

/** Horizontal grouped bars comparing succeeded vs failed per datasource. */
export function HBarCompareChart({
  data,
  emptyText = "暂无数据",
  height,
}: {
  data: { name: string; succeeded: number; failed: number }[];
  emptyText?: string;
  height?: number;
}) {
  if (!data.length)
    return <div className="ov-chart-empty">{emptyText}</div>;
  const option: echarts.EChartsOption = {
    animation: false,
    color: [CHART_OK, CHART_RISK],
    grid: { left: 8, right: 24, top: 30, bottom: 8, containLabel: true },
    tooltip: { trigger: "axis", axisPointer: { type: "shadow" } },
    legend: {
      top: 0,
      right: 0,
      itemWidth: 10,
      itemHeight: 10,
      textStyle: { fontSize: 11 },
    },
    xAxis: { type: "value", minInterval: 1 },
    yAxis: {
      type: "category",
      data: data.map((item) => item.name),
      axisLabel: { fontSize: 11 },
    },
    series: [
      {
        name: "成功",
        type: "bar",
        barMaxWidth: 12,
        data: data.map((item) => item.succeeded),
      },
      {
        name: "失败",
        type: "bar",
        barMaxWidth: 12,
        data: data.map((item) => item.failed),
      },
    ],
  };
  return (
    <EChart
      option={option}
      height={height ?? Math.max(200, 64 + data.length * 40)}
    />
  );
}

export interface ChartSeries {
  label: string;
  color: string;
  values: number[];
}

/**
 * Stacked bars for multi-series counts such as daily alerts by level. Series with no
 * positive value are dropped so an always-zero level does not add a dead legend entry.
 */
export function StackedBarChart({
  categories,
  series,
  emptyText,
  height = 200,
}: {
  categories: string[];
  series: ChartSeries[];
  emptyText: string;
  height?: number;
}) {
  const available = series.filter((item) => item.values.some((value) => value > 0));
  if (!categories.length || !available.length)
    return <div className="ov-chart-empty">{emptyText}</div>;
  const option: echarts.EChartsOption = {
    animation: false,
    color: available.map((item) => item.color),
    grid: { left: 32, right: 12, top: 18, bottom: 34, containLabel: true },
    tooltip: { trigger: "axis", axisPointer: { type: "shadow" } },
    legend: {
      bottom: 0,
      left: "center",
      itemWidth: 10,
      itemHeight: 10,
      textStyle: { fontSize: 11 },
    },
    xAxis: {
      type: "category",
      data: categories,
      axisLabel: { fontSize: 10 },
    },
    yAxis: { type: "value", minInterval: 1 },
    series: available.map((item) => ({
      name: item.label,
      type: "bar",
      stack: "total",
      barMaxWidth: 18,
      itemStyle: { color: item.color },
      data: item.values,
    })),
  };
  return <EChart option={option} height={height} />;
}

/** Formats a real sampled number into a compact, human readable unit. */
export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs >= 1e9) return (value / 1e9).toFixed(2) + "G";
  if (abs >= 1e6) return (value / 1e6).toFixed(2) + "M";
  if (abs >= 1e3) return (value / 1e3).toFixed(1) + "k";
  return String(Math.round(value));
}

/** Extracts a finite numeric series from sampled rows, in chronological order. */
export function numericSeries(
  rows: Record<string, unknown>[],
  key: string,
): number[] {
  return rows
    .map((row) => Number(row[key]))
    .filter((value) => Number.isFinite(value));
}

/**
 * Multi-series line chart driven exclusively by real sampled values.
 * Renders an explicit empty state when no valid values exist; never invents data.
 */
export function LineChart({
  series,
  emptyText,
  height = 166,
  unit = "",
}: {
  series: ChartSeries[];
  emptyText: string;
  height?: number;
  unit?: string;
}) {
  const available = series.filter((item) => item.values.length > 0);
  if (!available.length)
    return (
      <div className="mon-empty-chart" style={{ height }}>
        <strong>暂无有效采样</strong>
        <span>{emptyText}</span>
      </div>
    );

  const all = available.flatMap((item) => item.values);
  const max = Math.max(1, ...all);
  const width = 400;
  const chartHeight = 120;
  const points = (values: number[]) =>
    values
      .map((value, index) => {
        const x =
          values.length === 1 ? width / 2 : (index / (values.length - 1)) * width;
        const y = chartHeight - (value / max) * (chartHeight - 14) - 7;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
  const count = Math.max(...available.map((item) => item.values.length));

  return (
    <>
      <svg
        className="mon-chart"
        style={{ height }}
        viewBox={`0 0 ${width} ${chartHeight}`}
        preserveAspectRatio="none"
        role="img"
        aria-label="真实采样趋势图"
      >
        {[0, 1, 2, 3].map((line) => (
          <line
            key={line}
            x1="0"
            x2={width}
            y1={line * 40}
            y2={line * 40}
            stroke="#f1f5f9"
            strokeWidth="1"
          />
        ))}
        {available.map((item) => (
          <polyline
            key={item.label}
            points={points(item.values)}
            fill="none"
            stroke={item.color}
            strokeWidth="2"
            vectorEffect="non-scaling-stroke"
          />
        ))}
      </svg>
      <div className="mon-legend">
        {available.map((item) => (
          <span key={item.label}>
            <i style={{ background: item.color }} />
            {item.label}
          </span>
        ))}
      </div>
      <div className="mon-chart-foot">
        <span>{count} 个有效采样</span>
        <span>
          峰值 {formatNumber(max)}
          {unit}
        </span>
      </div>
    </>
  );
}

/** Tiny inline trend for KPI cards; empty when fewer than two samples. */
export function Sparkline({
  values,
  color,
}: {
  values: number[];
  color: string;
}) {
  if (values.length < 2)
    return <svg className="spark" viewBox="0 0 100 30" aria-hidden="true" />;
  const max = Math.max(1, ...values);
  const points = values
    .map((value, index) => {
      const x = (index / (values.length - 1)) * 100;
      const y = 28 - (value / max) * 26;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  return (
    <svg
      className="spark"
      viewBox="0 0 100 30"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <polyline
        points={points}
        fill="none"
        stroke={color}
        strokeWidth="2"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}
