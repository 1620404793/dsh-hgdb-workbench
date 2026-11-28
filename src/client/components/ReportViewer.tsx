import React, { useEffect, useRef, useState } from "react";
import type { EChartsOption } from "echarts";
import { request } from "../api.ts";
import { humanBytes, type Sample } from "../monitorData.ts";
import {
  STATUS_META,
  type Chapter,
  type InspectionReport,
  type Metric,
  type RadarDim,
  type ReportRow,
  type VisualData,
} from "../reportData.ts";
import { EChart } from "./charts.tsx";
import { PatrolOverview } from "./PatrolOverview.tsx";

/**
 * High-fidelity inspection report viewer, restored from the supplied report
 * prototype (patrol-report_*.html) and the reference platform's PatrolReports.vue.
 *
 * Layout, top to bottom:
 *   toolbar (expand/collapse all, print) -> header + meta -> pink health score
 *   bar -> left sticky TOC (20 chapters, status dots, scroll spy) -> right body
 *   (chapter cards / KV grid / paginated tables / expandable row details /
 *    ECharts radar, status bar, coverage donut and one-hour trends / AI slot) -> footer.
 *
 * The component is data-driven: it renders whatever InspectionReport it is
 * given. The real view supplies only genuine evidence (other chapters are
 * NO_DATA); the demo view supplies the labelled prototype snapshot.
 */

/**
 * Status palette — the same four tokens the reference platform uses for its report chips and charts
 * (critical / warning / success / unconnected). Keeping the chart colours identical to the status
 * dots is what makes a red bar and a red chapter dot mean the same thing.
 */
const STATUS_COLOR = {
  SEVERE: "#E03E3E",
  WARNING: "#D97706",
  NORMAL: "#16A34A",
  NO_DATA: "#9CA3AF",
} as const;

/** Axis/label greys of the reference report charts. */
const AXIS = "#6B6A67";
const GRID = "#E8E7E3";

/** Score bands match the reference platform: ≥80 正常, ≥60 警告, otherwise 严重. */
/**
 * Radar of the six capability dimensions, scored 0-100 by the backend.
 *
 * <p>Axes with no evidence (`value === null`) are labelled 未采集 and are left out of the polygon
 * instead of being plotted at zero, which would read as "worst score" for something that was never
 * measured. When fewer than three axes carry evidence the chart states that instead of drawing a
 * shape that cannot be interpreted — the reference platform draws a zero instead, which is exactly
 * the misreading this panel avoids.
 */
/** Chapter distribution: one bar per status, coloured by the same token as the chapter dots. */
function SeverityPanel({ status }: { status: VisualData["status"] }) {
  const total = status.reduce((s, b) => s + b.value, 0);
  if (total === 0)
    return (
      <div className="pr-chart">
        <figcaption>章节状态分布</figcaption>
        <div className="pr-chart-empty">本次没有章节状态可统计。</div>
      </div>
    );
  const option: EChartsOption = {
    grid: { left: 8, right: 12, top: 28, bottom: 8, containLabel: true },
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
    <div className="pr-chart">
      <figcaption>
        章节状态分布
        <span className="pr-fig-cap">共 {total} 章</span>
      </figcaption>
      <EChart option={option} height={250} />
    </div>
  );
}

/** Coverage as a two-slice donut: the collected share vs the chapters that produced no evidence. */
function CoveragePanel({ coverage }: { coverage: VisualData["coverage"] }) {
  if (coverage.percent === null || coverage.total === 0)
    return (
      <div className="pr-chart">
        <figcaption>采集覆盖</figcaption>
        <div className="pr-chart-empty">本次没有可统计的章节。</div>
      </div>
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
        label: { show: false },
        data: [
          { name: "已采集", value: coverage.collected },
          { name: "未采集", value: missing },
        ],
      },
    ],
  };
  return (
    <div className="pr-chart">
      <figcaption>
        采集覆盖
        <span className="pr-fig-cap">{coverage.percent}%</span>
      </figcaption>
      <EChart option={option} height={190} />
      <p className="pr-coverage-note">
        已采集 <b>{coverage.collected}</b> / {coverage.total} 章；未采集章节按「无数据」计分而非按「正常」。
      </p>
    </div>
  );
}

type TrendRow = { at: number; tps: number | null; sessions: number | null; bytes: number | null };
type TrendState =
  | { kind: "loading" | "unavailable" | "empty"; rows: TrendRow[] }
  | { kind: "ready"; rows: TrendRow[] }
  | { kind: "error"; rows: TrendRow[]; reason: string };

/**
 * One-hour trend of the platform's own monitor samples, anchored at the report's generation time.
 *
 * <p>The report itself is a single frozen snapshot; it carries no series. Reading the samples the
 * monitor collector already wrote is the only honest way to draw a trend, so the window is the hour
 * <em>before</em> the report and samples after it are excluded. When the instance is not monitored,
 * or the samples have passed their retention, the panel says so instead of drawing an empty axis.
 */
function TrendPanel({ report, metric }: { report: InspectionReport; metric: "tps" | "bytes" }) {
  const datasourceId = report.meta.datasourceId;
  const generatedAt = report.meta.generatedAtIso;
  const [state, setState] = useState<TrendState>({ kind: "loading", rows: [] });

  useEffect(() => {
    const end = Date.parse(generatedAt);
    // No instance / no timestamp: nothing to look up. The demo snapshot lands here on purpose.
    if (!datasourceId || !Number.isFinite(end)) {
      setState({ kind: "unavailable", rows: [] });
      return;
    }
    let cancelled = false;
    setState({ kind: "loading", rows: [] });
    const since = new Date(end - 3_600_000).toISOString();
    request<Sample[]>(
      `/monitor/${encodeURIComponent(datasourceId)}/history?since=${encodeURIComponent(since)}`,
    )
      .then((samples) => {
        if (cancelled) return;
        const rows: TrendRow[] = [];
        for (const sample of Array.isArray(samples) ? samples : []) {
          const at = Date.parse(String(sample.sampleTime ?? ""));
          // A sample taken after the report cannot explain it.
          if (!Number.isFinite(at) || at > end) continue;
          const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
          rows.push({
            at,
            tps: num(sample.tps),
            sessions: num(sample.activeSessions),
            bytes: num(sample.databaseBytes),
          });
        }
        rows.sort((a, b) => a.at - b.at);
        setState(rows.length >= 2 ? { kind: "ready", rows } : { kind: "empty", rows: [] });
      })
      .catch((failure: unknown) => {
        if (cancelled) return;
        setState({
          kind: "error",
          rows: [],
          reason: failure instanceof Error ? failure.message : String(failure),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [datasourceId, generatedAt]);

  const title = metric === "tps" ? "性能趋势 · 报告前 1 小时" : "容量趋势 · 报告前 1 小时";
  const shell = (body: React.ReactNode) => (
    <div className="pr-chart pr-chart-trend">
      <figcaption>
        {title}
        <span className="pr-fig-cap">本地监控采样</span>
      </figcaption>
      {body}
    </div>
  );

  if (state.kind === "unavailable")
    return shell(
      <div className="pr-chart-empty">该报告没有可回溯的实例或生成时间，不绘制趋势。</div>,
    );
  if (state.kind === "loading") return shell(<div className="pr-chart-empty">正在读取监控采样…</div>);
  if (state.kind === "error")
    return shell(<div className="pr-chart-empty">读取监控采样失败：{state.reason}</div>);
  if (state.kind === "empty")
    return shell(
      <div className="pr-chart-empty">
        报告生成前 1 小时没有可用的监控采样（监控未开启、采样过少或已过保留期）。
      </div>,
    );

  const times = state.rows.map((r) =>
    new Date(r.at).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" }),
  );
  const option: EChartsOption =
    metric === "tps"
      ? {
          grid: { left: 8, right: 12, top: 28, bottom: 28, containLabel: true },
          tooltip: { trigger: "axis" },
          legend: { bottom: 0, textStyle: { color: AXIS, fontSize: 11 } },
          xAxis: {
            type: "category",
            data: times,
            axisLabel: { color: AXIS, fontSize: 11, interval: "auto" },
            axisTick: { show: false },
            axisLine: { lineStyle: { color: "#C7C6CA" } },
          },
          yAxis: [
            {
              type: "value",
              name: "TPS",
              scale: true,
              nameTextStyle: { color: AXIS, fontSize: 11 },
              splitLine: { lineStyle: { color: GRID } },
              axisLabel: { color: AXIS, fontSize: 11 },
            },
            {
              type: "value",
              name: "活跃会话",
              minInterval: 1,
              nameTextStyle: { color: AXIS, fontSize: 11 },
              splitLine: { show: false },
              axisLabel: { color: AXIS, fontSize: 11 },
            },
          ],
          series: [
            {
              name: "TPS",
              type: "line",
              yAxisIndex: 0,
              smooth: true,
              showSymbol: false,
              connectNulls: false,
              data: state.rows.map((r) => r.tps),
              lineStyle: { color: "#f47421", width: 2 },
              areaStyle: { color: "rgba(244,116,33,0.10)" },
            },
            {
              name: "活跃会话",
              type: "line",
              yAxisIndex: 1,
              smooth: true,
              showSymbol: false,
              connectNulls: false,
              data: state.rows.map((r) => r.sessions),
              lineStyle: { color: "#7C3AED", width: 1.5, type: "dashed" },
            },
          ],
        }
      : {
          grid: { left: 8, right: 12, top: 28, bottom: 28, containLabel: true },
          tooltip: { trigger: "axis" },
          xAxis: {
            type: "category",
            data: times,
            axisLabel: { color: AXIS, fontSize: 11, interval: "auto" },
            axisTick: { show: false },
            axisLine: { lineStyle: { color: "#C7C6CA" } },
          },
          yAxis: {
            type: "value",
            scale: true,
            name: "数据库大小",
            nameTextStyle: { color: AXIS, fontSize: 11 },
            splitLine: { lineStyle: { color: GRID } },
            axisLabel: { color: AXIS, fontSize: 11, formatter: (v: number) => humanBytes(v) },
          },
          series: [
            {
              name: "数据库大小",
              type: "line",
              smooth: true,
              showSymbol: false,
              connectNulls: false,
              data: state.rows.map((r) => r.bytes),
              lineStyle: { color: "#0E7490", width: 2 },
              areaStyle: { color: "rgba(14,116,144,0.10)" },
            },
          ],
        };
  return shell(<EChart option={option} height={230} />);
}

function ChapterChart({
  kind,
  visual,
  report,
  code,
}: {
  kind: NonNullable<Chapter["chart"]>;
  visual: VisualData;
  report: InspectionReport;
  code: string;
}) {
  // 综合可视化已升级为可增删图表的总览面板（KPI 条 + 8 张可选图）。
  if (kind === "radar")
    return <PatrolOverview visual={visual} chapters={report.chapters} score={report.score} />;
  if (kind === "trend")
    return <TrendPanel report={report} metric={code === "CAPACITY" ? "bytes" : "tps"} />;
  if (kind === "bar") return <SeverityPanel status={visual.status} />;
  return <CoveragePanel coverage={visual.coverage} />;
}

function ReportTable({ columns, rows, tableKey }: { columns: string[]; rows: ReportRow[]; tableKey: string }) {
  const [picked, setPicked] = useState<ReportRow | null>(null);
  const long = rows.length > 12;
  return (
    <div className="pr-table-block">
      <div className={`pr-scroll${long ? " pr-scroll-long" : ""}`}>
        <table>
          <thead>
            <tr>
              {columns.map((c) => <th key={c}>{c}</th>)}
              <th className="pr-detail-col">详情</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              // Every cell keeps one line and exposes the full text on hover, like the reference
              // report: a 处置建议 paragraph wrapped over six lines makes the table unreadable at
              // the exact moment it needs scanning. The full row lives behind the 详情 button in a
              // dialog, so scanning stays one row per record instead of doubling the table height.
              <tr key={`${tableKey}-${i}`}>
                {row.cells.map((cell, j) => (
                  <td key={j} title={cell}>
                    <span className="pr-cell">{cell}</span>
                  </td>
                ))}
                <td className="pr-detail-col">
                  <button
                    type="button"
                    className="pr-detail-btn"
                    onClick={() => setPicked(row)}
                    aria-label={`查看详情 · ${row.cells[0] ?? ""}`}
                  >
                    详情
                  </button>
                </td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr><td colSpan={columns.length + 1}>本次无明细分项。</td></tr>
            )}
          </tbody>
        </table>
      </div>
      {picked && (
        <RowDetailDialog columns={columns} row={picked} onClose={() => setPicked(null)} />
      )}
    </div>
  );
}

function RowDetailDialog({
  columns,
  row,
  onClose,
}: {
  columns: string[];
  row: ReportRow;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  // 列值先按表头顺序铺开，再补上原始行里没进表格的字段；空值不藏，写「—」。
  const extra = (row.detail ?? []).filter((d) => !columns.includes(d.label));
  return (
    <div className="pr-modal-mask" role="presentation" onClick={onClose}>
      <div
        className="pr-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`明细 · ${row.cells[0] ?? ""}`}
        onClick={(event) => event.stopPropagation()}
      >
        <header>
          <h3>明细 · {row.cells[0] ?? "—"}</h3>
          <button type="button" className="pr-modal-close" aria-label="关闭" onClick={onClose}>
            ×
          </button>
        </header>
        <dl className="pr-modal-pairs">
          {columns.map((column, index) => (
            <div key={`c-${column}`}>
              <dt>{column}</dt>
              <dd>{row.cells[index] ?? "—"}</dd>
            </div>
          ))}
          {extra.map((field) => (
            <div key={`d-${field.label}`}>
              <dt>{field.label}</dt>
              <dd>{field.value}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
}

/** 关键指标卡：label 上、value 下，网格自适应列数（概览 12 卡与普通章节 3-5 卡共用）。 */
function MetricCards({ metrics }: { metrics: Metric[] }) {
  if (!metrics.length) return null;
  return (
    <div className="pr-kv-grid">
      {metrics.map((m) => (
        <div className="pr-kv" key={m.label}>
          <span className="pr-kv-k">{m.label}</span>
          <span className="pr-kv-v">{m.value}</span>
        </div>
      ))}
    </div>
  );
}

function ChapterCard({
  chapter,
  index,
  total,
  visual,
  report,
}: {
  chapter: Chapter;
  index: number;
  total: number;
  visual: VisualData;
  report: InspectionReport;
}) {
  const meta = STATUS_META[chapter.status];
  return (
    <section className="pr-chapter" id={`pr-ch-${chapter.code}`}>
      <h2>
        <span className="pr-dot" style={{ background: meta.color }} />
        {chapter.title}
        <span className="pr-num">{index + 1} / {total}</span>
      </h2>
      {chapter.summary && <p className="pr-summary">{chapter.summary}</p>}
      {chapter.metrics.length > 0 && (
        <>
          <h3>关键指标</h3>
          <MetricCards metrics={chapter.metrics} />
        </>
      )}
      {chapter.groups?.map((group) => (
        <section className="pr-group" key={group.title}>
          <header>
            <h4>{group.title}</h4>
            {group.caption && <span className="pr-group-caption">{group.caption}</span>}
          </header>
          <MetricCards metrics={group.metrics} />
        </section>
      ))}
      {chapter.chart && (
        <ChapterChart kind={chapter.chart} visual={visual} report={report} code={chapter.code} />
      )}
      {(chapter.tables ?? (chapter.table ? [chapter.table] : [])).map((table, index) => (
        <ReportTable
          key={`${chapter.code}-table-${index}`}
          columns={table.columns}
          rows={table.rows}
          tableKey={`${chapter.code}-${index}`}
        />
      ))}
      {chapter.status === "NO_DATA" && (
        <div className="pr-warning">本次无数据：{chapter.note ?? "未采集到证据。"}</div>
      )}
      {chapter.note && chapter.status !== "NO_DATA" && (
        <p className="pr-note">{chapter.note}</p>
      )}
    </section>
  );
}

/**
 * Memoized: the 20-chapter report is ~1100 nodes driven solely by `report`.
 * Callers pass a stable module-level report object, so parent re-renders must
 * not rebuild this tree — only its own expand/scroll interactions should.
 */
export const ReportViewer = React.memo(function ReportViewer({ report }: { report: InspectionReport }) {
  const [active, setActive] = useState(report.chapters[0]?.code ?? "");
  const bodyRef = useRef<HTMLDivElement>(null);

  // Scroll spy: highlight the TOC entry of the chapter currently in view.
  useEffect(() => {
    const root = bodyRef.current;
    // Some environments (e.g. jsdom, older browsers) lack IntersectionObserver;
    // TOC click-to-jump still works, so degrade gracefully instead of throwing.
    if (!root || typeof IntersectionObserver === "undefined") return;
    const sections = Array.from(root.querySelectorAll<HTMLElement>("[id^='pr-ch-']"));
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (visible) setActive(visible.target.id.replace("pr-ch-", ""));
      },
      { rootMargin: "-10% 0px -80% 0px", threshold: 0 },
    );
    sections.forEach((s) => observer.observe(s));
    return () => observer.disconnect();
  }, [report]);

  const jump = (code: string) => {
    setActive(code);
    const el = document.getElementById(`pr-ch-${code}`);
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const scoreColor =
    report.score === null
      ? "#9CA3AF"
      : report.score >= 80
        ? "#16A34A"
        : report.score >= 60
          ? "#D97706"
          : "#E03E3E";

  const bodyChapters = report.chapters.filter((c) => c.code !== "VISUAL" && c.code !== "DB_OVERVIEW");
  const headChapters = report.chapters.filter((c) => c.code === "VISUAL" || c.code === "DB_OVERVIEW");

  return (
    <div className="pr">
      <header className="pr-hd">
        <div className="pr-hd-row">
          <h1>{report.meta.title}</h1>
          {/* Score: the number itself carries the emphasis — no tinted frame, no border. */}
          <span className="pr-hd-score">
            <em>健康评分</em>
            <b style={{ color: scoreColor }}>{report.score === null ? "—" : report.score}</b>
            {report.score !== null && <i>/100</i>}
          </span>
        </div>
      </header>

      <div className="pr-layout">
        <aside className="pr-toc">
          <h2>报告目录</h2>
          {report.chapters.map((c) => (
            <a
              key={c.code}
              href={`#pr-ch-${c.code}`}
              className={active === c.code ? "active" : ""}
              onClick={(e) => { e.preventDefault(); jump(c.code); }}
            >
              <span className="pr-dot" style={{ background: STATUS_META[c.status].color }} />
              <span>{c.title}</span>
            </a>
          ))}
        </aside>

        <div className="pr-main" ref={bodyRef}>
          {headChapters.map((c, i) => (
            <ChapterCard key={c.code} chapter={c} index={i} total={report.chapters.length} visual={report.visual} report={report} />
          ))}
          {bodyChapters.map((c, i) => (
            <ChapterCard key={c.code} chapter={c} index={i + headChapters.length} total={report.chapters.length} visual={report.visual} report={report} />
          ))}
        </div>
      </div>

      <footer>
        报告数值来自本次执行时对实例的只读采样；趋势曲线来自报告生成前 1 小时的平台监控采样。未采集到的检查项按原始状态显示，未以模拟数据补齐。
      </footer>
    </div>
  );
});
