import React, { useEffect, useMemo, useRef, useState } from "react";
import type { EChartsOption } from "echarts";
import { STATUS_META, type Chapter, type ChapterStatus, type VisualData } from "../reportData.ts";
import { EChart } from "./charts.tsx";

/**
 * 综合可视化：报告的总览页。
 *
 * 每张图表都是同一份证据的另一个切面，所以这里只做聚合，不再采集。图表可增删：读者可以只看自己
 * 关心的切面（例如只看扣分排行），选择记在 localStorage，刷新与导出报告都沿用同一份布局。
 */

const STATUS_COLOR = {
  SEVERE: STATUS_META.SEVERE.color,
  WARNING: STATUS_META.WARNING.color,
  NORMAL: STATUS_META.NORMAL.color,
  NO_DATA: STATUS_META.NO_DATA.color,
} as const;

const AXIS = "#6B6A67";
const GRID = "#E8E7E3";

/** 每张图表的标识、标题与一句话说明；顺序即菜单与「全部图表」的展示顺序。 */
const CHART_META = {
  dimension: { title: "维度问题分布", caption: "各维度下的严重 / 警告 / 无数据章节数" },
  deduction: { title: "扣分排行", caption: "对总分影响最大的章节" },
  radar: { title: "六维健康雷达", caption: "六个维度的健康分（0-100）" },
  status: { title: "章节状态分布", caption: "按严重程度统计章节数" },
  coverage: { title: "采集覆盖", caption: "有证据的章节占比" },
  issues: { title: "问题章节", caption: "需要处置的章节清单" },
  lowest: { title: "章节健康分", caption: "得分最低的章节及其等级" },
  gauge: { title: "总体健康分", caption: "总分与等级区间" },
} as const;

export type ChartKey = keyof typeof CHART_META;

const CHART_KEYS = Object.keys(CHART_META) as ChartKey[];

/** 默认布局：结论先行的四张图（维度问题分布、扣分排行、雷达、状态分布），其余按需添加。 */
const DEFAULT_CHARTS: ChartKey[] = ["dimension", "deduction", "radar", "status"];

// v2：默认布局与顺序已调整，换 key 让旧布局自然失效，避免用户停留在旧四张图。
const STORAGE_KEY = "hgdb.patrol.charts.v2";

function isChartKey(value: unknown): value is ChartKey {
  return typeof value === "string" && (CHART_KEYS as string[]).includes(value);
}

/** 读取上次的图表布局；损坏或旧版本数据一律回落到默认布局。 */
export function readChartLayout(): ChartKey[] {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_CHARTS;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return DEFAULT_CHARTS;
    const keys = parsed.filter(isChartKey);
    // 去重但保留用户顺序。
    return Array.from(new Set(keys));
  } catch {
    return DEFAULT_CHARTS;
  }
}

function writeChartLayout(keys: ChartKey[]) {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(keys));
  } catch {
    // 隐私模式/配额满：布局只影响本次会话，不阻断报告渲染。
  }
}

/** 图表卡片外壳：统一的标题、说明与移除按钮，避免每张图各写一套。 */
function ChartFrame({
  title,
  caption,
  onRemove,
  wide,
  children,
}: {
  title: string;
  caption?: string;
  onRemove?: () => void;
  wide?: boolean;
  children: React.ReactNode;
}) {
  return (
    <figure className={`pr-chart${wide ? " pr-chart-wide" : ""}`}>
      <figcaption>
        <span className="pr-chart-title">{title}</span>
        {caption && <span className="pr-fig-cap">{caption}</span>}
        {onRemove && (
          <button
            type="button"
            className="pr-chart-del"
            aria-label={`移除图表 ${title}`}
            title="从总览移除该图表"
            onClick={onRemove}
          >
            ×
          </button>
        )}
      </figcaption>
      {children}
    </figure>
  );
}

function gradeColor(value: number | null): string {
  if (value === null) return STATUS_COLOR.NO_DATA;
  if (value >= 80) return STATUS_COLOR.NORMAL;
  if (value >= 60) return STATUS_COLOR.WARNING;
  return STATUS_COLOR.SEVERE;
}

function gradeLabel(value: number | null): string {
  if (value === null) return "未采集";
  if (value >= 80) return "正常";
  if (value >= 60) return "警告";
  return "严重";
}

function RadarPanel({ dims, note, onRemove }: { dims: VisualData["radar"]; note: string; onRemove?: () => void }) {
  const measured = dims.filter((d) => d.value !== null);
  if (measured.length < 3)
    return (
      <ChartFrame title={CHART_META.radar.title} caption={CHART_META.radar.caption} onRemove={onRemove} wide>
        <div className="pr-chart-empty">
          {measured.length === 0
            ? "本次未采集到六维证据，不绘制雷达轮廓。"
            : `仅 ${measured.length} 个维度有证据（至少需要 3 个才能构成轮廓），不绘制雷达图以免误读。`}
        </div>
      </ChartFrame>
    );
  const option: EChartsOption = {
    tooltip: {
      trigger: "item",
      formatter: () =>
        dims.map((d) => `${d.name}: ${d.value === null ? "未采集" : `${d.value} · ${gradeLabel(d.value)}`}`).join("<br/>"),
    },
    radar: {
      // A null axis is plotted at 0 only because a radar needs a coordinate; the label says
      // 未采集 so the dip is never read as a measured zero.
      indicator: dims.map((d) => ({
        name: d.value === null ? `${d.name}（未采集）` : d.name,
        max: 100,
      })),
      radius: "64%",
      center: ["50%", "52%"],
      axisName: { color: AXIS, fontSize: 11 },
      splitLine: { lineStyle: { color: GRID } },
      splitArea: { areaStyle: { color: ["#FAF9F7", "#FFFFFF"] } },
      axisLine: { lineStyle: { color: GRID } },
    },
    series: [
      {
        type: "radar",
        symbol: "circle",
        data: [
          {
            value: dims.map((d) => d.value ?? 0),
            name: "六维健康",
            areaStyle: { color: "rgba(244,116,33,0.14)" },
            lineStyle: { color: "#f47421", width: 2 },
            itemStyle: { color: "#f47421" },
            symbolSize: 4,
          },
        ],
      },
    ],
  };
  return (
    <ChartFrame title={CHART_META.radar.title} caption={CHART_META.radar.caption} onRemove={onRemove} wide>
      <EChart option={option} height={250} />
      <ul className="pr-radar-legend">
        {dims.map((d) => (
          <li key={d.name}>
            <span className="pr-lg-dot" style={{ background: gradeColor(d.value) }} />
            <span className="pr-lg-name">{d.name}</span>
            <b>{d.value === null ? "未采集" : d.value}</b>
          </li>
        ))}
      </ul>
      {note && <p className="pr-chart-note">{note}</p>}
    </ChartFrame>
  );
}

function SeverityPanel({ status, onRemove }: { status: VisualData["status"]; onRemove?: () => void }) {
  const total = status.reduce((s, b) => s + b.value, 0);
  if (total === 0)
    return (
      <ChartFrame title={CHART_META.status.title} onRemove={onRemove}>
        <div className="pr-chart-empty">本次没有章节状态可统计。</div>
      </ChartFrame>
    );
  const option: EChartsOption = {
    grid: { left: 4, right: 12, top: 30, bottom: 4, containLabel: true },
    tooltip: { trigger: "axis" },
    xAxis: {
      type: "category",
      data: status.map((b) => b.label),
      axisLabel: { color: AXIS, fontSize: 11 },
      axisTick: { show: false },
      axisLine: { lineStyle: { color: "#C7C6CA" } },
    },
    yAxis: {
      type: "value",
      minInterval: 1,
      splitLine: { lineStyle: { color: GRID } },
      axisLabel: { color: AXIS, fontSize: 11 },
    },
    series: [
      {
        type: "bar",
        barWidth: "46%",
        data: status.map((b) => ({
          value: b.value,
          itemStyle: { color: b.color, borderRadius: [3, 3, 0, 0] },
        })),
        label: { show: true, position: "top", color: "#1D1D1F", fontSize: 11 },
      },
    ],
  };
  return (
    <ChartFrame title={CHART_META.status.title} caption={`共 ${total} 章`} onRemove={onRemove}>
      <EChart option={option} height={230} />
    </ChartFrame>
  );
}

function IssueRanking({ issues, onRemove }: { issues: VisualData["issues"]; onRemove?: () => void }) {
  const sorted = [...issues].sort((a, b) =>
    a.severity === b.severity ? 0 : a.severity === "SEVERE" ? -1 : 1,
  );
  const severe = issues.filter((i) => i.severity === "SEVERE").length;
  return (
    <ChartFrame
      title={CHART_META.issues.title}
      caption={`${severe} 严重 · ${issues.length - severe} 警告`}
      onRemove={onRemove}
    >
      {sorted.length === 0 ? (
        <div className="pr-chart-empty">本次未发现严重或警告章节。</div>
      ) : (
        <ul className="pr-issues">
          {sorted.map((i) => (
            <li key={i.label} data-severity={i.severity}>
              <span className="pr-issue-bar" />
              <span className="pr-issue-name">{i.label}</span>
              <span className="pr-issue-tag">{i.severity === "SEVERE" ? "严重" : "警告"}</span>
            </li>
          ))}
        </ul>
      )}
    </ChartFrame>
  );
}

function CoveragePanel({ coverage, onRemove }: { coverage: VisualData["coverage"]; onRemove?: () => void }) {
  if (coverage.percent === null || coverage.total === 0)
    return (
      <ChartFrame title={CHART_META.coverage.title} onRemove={onRemove}>
        <div className="pr-chart-empty">本次没有可统计的章节。</div>
      </ChartFrame>
    );
  const missing = Math.max(0, coverage.total - coverage.collected);
  const option: EChartsOption = {
    tooltip: { trigger: "item", formatter: "{b}: {c} 章 ({d}%)" },
    color: [STATUS_COLOR.NORMAL, "#E5E5EA"],
    series: [
      {
        type: "pie",
        radius: ["58%", "82%"],
        center: ["50%", "50%"],
        avoidLabelOverlap: true,
        label: {
          show: true,
          position: "center",
          formatter: `${coverage.percent}%`,
          fontSize: 20,
          fontWeight: 600,
          color: "#1D1D1F",
        },
        data: [
          { name: "已采集", value: coverage.collected },
          { name: "未采集", value: missing },
        ],
      },
    ],
  };
  return (
    <ChartFrame title={CHART_META.coverage.title} caption={`${coverage.collected} / ${coverage.total} 章`} onRemove={onRemove}>
      <EChart option={option} height={200} />
      <p className="pr-coverage-note">
        未采集章节按「无数据」计分而非按「正常」。
      </p>
    </ChartFrame>
  );
}

/** 章节 → 维度（与雷达同一套分组，避免两处口径漂移）。 */
function dimensionGroups(): { name: string; codes: string[] }[] {
  return [
    { name: "性能", codes: ["PERF", "SLOW_SQL", "WAIT_EVENT", "INSTANCE_EFFICIENCY"] },
    { name: "配置", codes: ["PARAM"] },
    { name: "容量", codes: ["CAPACITY", "SEGMENT"] },
    { name: "可用性", codes: ["WAL", "BACKUP", "REPLICATION", "ALERT"] },
    { name: "稳定性", codes: ["LOCK", "SESSION", "INDEX_HEALTH", "VACUUM", "RISK"] },
  ];
}

/** 状态扣分权重：与总分算法一致（严重 8 / 警告 3 / 无数据 2）。 */
const DEDUCTION: Record<ChapterStatus, number> = {
  SEVERE: 8,
  WARNING: 3,
  NO_DATA: 2,
  NORMAL: 0,
};

function DimensionPanel({ chapters, onRemove }: { chapters: Chapter[]; onRemove?: () => void }) {
  const statusOf = new Map(chapters.map((c) => [c.code, c.status]));
  const groups = dimensionGroups();
  const rows = groups.map((group) => {
    const counts = { SEVERE: 0, WARNING: 0, NO_DATA: 0, NORMAL: 0 } as Record<ChapterStatus, number>;
    for (const code of group.codes) {
      const status = statusOf.get(code);
      if (status) counts[status] += 1;
    }
    return { name: group.name, counts, total: group.codes.length };
  });
  const series = (["SEVERE", "WARNING", "NORMAL", "NO_DATA"] as ChapterStatus[]).map((status) => ({
    name: STATUS_META[status].label,
    type: "bar" as const,
    stack: "total",
    barWidth: "52%",
    itemStyle: { color: STATUS_COLOR[status] },
    data: rows.map((r) => r.counts[status]),
    emphasis: { focus: "series" as const },
  }));
  const option: EChartsOption = {
    grid: { left: 4, right: 12, top: 28, bottom: 4, containLabel: true },
    tooltip: { trigger: "axis", axisPointer: { type: "shadow" } },
    legend: { top: 0, left: 0, itemWidth: 9, itemHeight: 9, textStyle: { fontSize: 11, color: AXIS } },
    xAxis: {
      type: "category",
      data: rows.map((r) => r.name),
      axisLabel: { color: AXIS, fontSize: 11 },
      axisTick: { show: false },
      axisLine: { lineStyle: { color: "#C7C6CA" } },
    },
    yAxis: {
      type: "value",
      minInterval: 1,
      splitLine: { lineStyle: { color: GRID } },
      axisLabel: { color: AXIS, fontSize: 11 },
    },
    series,
  };
  return (
    <ChartFrame
      title={CHART_META.dimension.title}
      caption={CHART_META.dimension.caption}
      onRemove={onRemove}
      wide
    >
      <EChart option={option} height={230} />
    </ChartFrame>
  );
}

function DeductionPanel({ chapters, onRemove }: { chapters: Chapter[]; onRemove?: () => void }) {
  const ranked = chapters
    .filter((c) => c.code !== "VISUAL" && c.code !== "HEALTH_OVERVIEW" && c.status !== "NORMAL")
    .map((c) => ({ title: c.title, status: c.status, value: DEDUCTION[c.status] }))
    .filter((r) => r.value > 0)
    .sort((a, b) => b.value - a.value)
    .slice(0, 8)
    .reverse();
  if (!ranked.length)
    return (
      <ChartFrame title={CHART_META.deduction.title} onRemove={onRemove}>
        <div className="pr-chart-empty">本次没有扣分项，全部章节正常。</div>
      </ChartFrame>
    );
  const option: EChartsOption = {
    grid: { left: 4, right: 40, top: 8, bottom: 4, containLabel: true },
    tooltip: { trigger: "axis", axisPointer: { type: "shadow" } },
    xAxis: {
      type: "value",
      minInterval: 1,
      splitLine: { lineStyle: { color: GRID } },
      axisLabel: { color: AXIS, fontSize: 11 },
    },
    yAxis: {
      type: "category",
      data: ranked.map((r) => r.title),
      axisLabel: { color: AXIS, fontSize: 11 },
      axisTick: { show: false },
      axisLine: { lineStyle: { color: GRID } },
    },
    series: [
      {
        type: "bar",
        barWidth: "58%",
        data: ranked.map((r) => ({
          value: r.value,
          itemStyle: { color: STATUS_COLOR[r.status], borderRadius: [0, 3, 3, 0] },
        })),
        label: { show: true, position: "right", color: "#1D1D1F", fontSize: 11, formatter: "-{c}" },
      },
    ],
  };
  return (
    <ChartFrame
      title={CHART_META.deduction.title}
      caption={`共扣 ${ranked.reduce((s, r) => s + r.value, 0)} 分`}
      onRemove={onRemove}
      wide
    >
      <EChart option={option} height={230} />
    </ChartFrame>
  );
}

function LowestPanel({ chapters, onRemove }: { chapters: Chapter[]; onRemove?: () => void }) {
  const ranked = chapters
    .filter((c) => c.code !== "VISUAL" && c.code !== "HEALTH_OVERVIEW")
    .map((c) => ({ title: c.title, status: c.status, value: Math.max(0, 100 - DEDUCTION[c.status]) }))
    .sort((a, b) => a.value - b.value)
    .slice(0, 8)
    .reverse();
  if (!ranked.length)
    return (
      <ChartFrame title={CHART_META.lowest.title} onRemove={onRemove}>
        <div className="pr-chart-empty">本次没有章节得分可统计。</div>
      </ChartFrame>
    );
  const option: EChartsOption = {
    grid: { left: 4, right: 40, top: 8, bottom: 4, containLabel: true },
    tooltip: { trigger: "axis", axisPointer: { type: "shadow" } },
    xAxis: {
      type: "value",
      min: 0,
      max: 100,
      splitLine: { lineStyle: { color: GRID } },
      axisLabel: { color: AXIS, fontSize: 11 },
    },
    yAxis: {
      type: "category",
      data: ranked.map((r) => r.title),
      axisLabel: { color: AXIS, fontSize: 11 },
      axisTick: { show: false },
      axisLine: { lineStyle: { color: GRID } },
    },
    series: [
      {
        type: "bar",
        barWidth: "58%",
        data: ranked.map((r) => ({
          value: r.value,
          itemStyle: { color: gradeColor(r.value), borderRadius: [0, 3, 3, 0] },
        })),
        label: { show: true, position: "right", color: "#1D1D1F", fontSize: 11 },
      },
    ],
  };
  return (
    <ChartFrame
      title={CHART_META.lowest.title}
      caption="按 100 分制折算，取最低 8 章"
      onRemove={onRemove}
      wide
    >
      <EChart option={option} height={230} />
    </ChartFrame>
  );
}

function GaugePanel({ score, onRemove }: { score: number | null; onRemove?: () => void }) {
  if (score === null)
    return (
      <ChartFrame title={CHART_META.gauge.title} onRemove={onRemove}>
        <div className="pr-chart-empty">本次未产生健康评分。</div>
      </ChartFrame>
    );
  const option: EChartsOption = {
    series: [
      {
        type: "gauge",
        startAngle: 220,
        endAngle: -40,
        min: 0,
        max: 100,
        splitNumber: 5,
        radius: "92%",
        center: ["50%", "62%"],
        progress: { show: false },
        axisLine: {
          lineStyle: {
            width: 12,
            color: [
              [0.6, STATUS_COLOR.SEVERE],
              [0.8, STATUS_COLOR.WARNING],
              [1, STATUS_COLOR.NORMAL],
            ],
          },
        },
        pointer: { width: 4, length: "58%", itemStyle: { color: "#3D3935" } },
        axisTick: { show: false },
        splitLine: { length: 8, lineStyle: { color: "#fff", width: 2 } },
        axisLabel: { color: AXIS, fontSize: 10, distance: 12 },
        detail: {
          valueAnimation: false,
          offsetCenter: [0, "18%"],
          fontSize: 26,
          fontWeight: 600,
          color: gradeColor(score),
          formatter: "{value}",
        },
        title: { offsetCenter: [0, "54%"], fontSize: 11, color: AXIS },
        data: [{ value: score, name: `${gradeLabel(score)} · /100` }],
      },
    ],
  };
  return (
    <ChartFrame title={CHART_META.gauge.title} caption={gradeLabel(score)} onRemove={onRemove}>
      <EChart option={option} height={200} />
    </ChartFrame>
  );
}

export function PatrolOverview({
  visual,
  chapters,
  score,
}: {
  visual: VisualData;
  chapters: Chapter[];
  score: number | null;
}) {
  const [visible, setVisible] = useState<ChartKey[]>(readChartLayout());
  useEffect(() => writeChartLayout(visible), [visible]);

  // 「添加图表」菜单在点击页面其他位置后自动折叠。
  const menuRef = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const onDocDown = (event: MouseEvent) => {
      const el = menuRef.current;
      if (el?.open && !el.contains(event.target as Node)) el.open = false;
    };
    document.addEventListener("mousedown", onDocDown);
    return () => document.removeEventListener("mousedown", onDocDown);
  }, []);

  const bodyChapters = useMemo(
    () => chapters.filter((c) => c.code !== "VISUAL" && c.code !== "HEALTH_OVERVIEW"),
    [chapters],
  );
  const hidden = CHART_KEYS.filter((key) => !visible.includes(key));

  const remove = (key: ChartKey) => setVisible((current) => current.filter((k) => k !== key));
  const add = (key: ChartKey) =>
    setVisible((current) => (current.includes(key) ? current : [...current, key]));

  const panel = (key: ChartKey, onRemove: () => void) => {
    switch (key) {
      case "radar":
        return <RadarPanel dims={visual.radar} note={visual.radarNote} onRemove={onRemove} />;
      case "status":
        return <SeverityPanel status={visual.status} onRemove={onRemove} />;
      case "coverage":
        return <CoveragePanel coverage={visual.coverage} onRemove={onRemove} />;
      case "issues":
        return <IssueRanking issues={visual.issues} onRemove={onRemove} />;
      case "dimension":
        return <DimensionPanel chapters={bodyChapters} onRemove={onRemove} />;
      case "deduction":
        return <DeductionPanel chapters={bodyChapters} onRemove={onRemove} />;
      case "lowest":
        return <LowestPanel chapters={bodyChapters} onRemove={onRemove} />;
      case "gauge":
        return <GaugePanel score={score} onRemove={onRemove} />;
    }
  };

  return (
    <div className="pr-overview">
      <div className="pr-chart-bar">
        <span className="pr-chart-count">
          总览图表 <b>{visible.length}</b> / {CHART_KEYS.length}
        </span>
        <details className="pr-chart-add" ref={menuRef}>
          <summary>添加图表</summary>
          <ul>
            <li className="pr-chart-add-all">
              <button type="button" onClick={() => setVisible(CHART_KEYS)}>
                <b>全部图表</b>
                <span>一次性显示全部 {CHART_KEYS.length} 张</span>
              </button>
            </li>
            {hidden.length === 0 ? (
              <li className="pr-chart-add-empty">全部图表都已显示</li>
            ) : (
              hidden.map((key) => (
                <li key={key}>
                  <button type="button" onClick={() => add(key)}>
                    <b>{CHART_META[key].title}</b>
                    <span>{CHART_META[key].caption}</span>
                  </button>
                </li>
              ))
            )}
            {visible.length > 0 && (
              <li className="pr-chart-add-reset">
                <button type="button" onClick={() => setVisible(DEFAULT_CHARTS)}>
                  恢复默认布局
                </button>
              </li>
            )}
          </ul>
        </details>
      </div>
      {visible.length === 0 ? (
        <div className="pr-chart-empty pr-overview-empty">
          已隐藏全部图表。用右上角「添加图表」重新选择要看的切面。
        </div>
      ) : (
        <div className="pr-charts">
          {visible.map((key) => (
            <React.Fragment key={key}>{panel(key, () => remove(key))}</React.Fragment>
          ))}
        </div>
      )}
    </div>
  );
}