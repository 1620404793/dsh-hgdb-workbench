import type { Chapter, InspectionReport, Metric } from "./reportData.ts";

/**
 * Self-contained HTML export of a report, mirroring the reference platform's 导出报告.
 *
 * The export is built from the report model rather than by scraping the page: the on-screen
 * view paginates tables at 10 rows and truncates cells, and an exported report must carry every
 * row and the full text. Charts are copied as inline SVG from the mounted ECharts instances,
 * which keeps the file self-contained with no script, no network and no external stylesheet.
 */

/** One captured chart: its caption and the SVG markup ECharts produced. */
export interface ChartCapture {
  title: string;
  svg: string;
}

const STATUS_LABEL: Record<Chapter["status"], string> = {
  SEVERE: "严重",
  WARNING: "警告",
  NORMAL: "正常",
  NO_DATA: "无数据",
};

const STATUS_TONE: Record<Chapter["status"], string> = {
  SEVERE: "#e03e3e",
  WARNING: "#d97706",
  NORMAL: "#16a34a",
  NO_DATA: "#9ca3af",
};

/** Every interpolated value goes through this: instance names and query text are untrusted. */
export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Caption text without the small "6 / 6 维有证据" annotation that follows it. */
function captionText(figcaption: Element): string {
  // 图表标题现在包在 .pr-chart-title 里（旁边还有说明与移除按钮），优先取它。
  const title = figcaption.querySelector(".pr-chart-title");
  if (title?.textContent) return title.textContent.trim();
  return Array.from(figcaption.childNodes)
    .filter((node) => node.nodeType === Node.TEXT_NODE)
    .map((node) => node.textContent ?? "")
    .join("")
    .trim();
}

/**
 * Copies the charts currently drawn in `root`.
 *
 * Charts that rendered an empty state have no `<svg>` and are skipped: the export then states the
 * absence in the section body instead of embedding a blank frame.
 */
export function collectChartSvgs(root: HTMLElement | null): ChartCapture[] {
  if (!root) return [];
  const captures: ChartCapture[] = [];
  for (const block of Array.from(root.querySelectorAll<HTMLElement>(".pr-chart"))) {
    const svg = block.querySelector("svg");
    if (!svg) continue;
    const caption = block.querySelector("figcaption");
    captures.push({
      title: caption ? captionText(caption) : "",
      svg: sanitizeChartSvg(svg, caption ? captionText(caption) : ""),
    });
  }
  return captures;
}

/**
 * Turns the on-screen ECharts SVG into a static, flow-laid-out image.
 *
 * <p>zrender writes `style="position:absolute;left:0;top:0"` on every root svg because each
 * chart owns a positioned container in the app. Copied verbatim into the export, all charts
 * anchor to the same page corner and paint on top of each other — the "garbled" export. The
 * clone also needs a viewBox, otherwise dropping the pixel width/height would collapse it.
 */
function sanitizeChartSvg(svg: SVGSVGElement, title: string): string {
  const clone = svg.cloneNode(true) as SVGSVGElement;
  const rect = svg.getBoundingClientRect();
  const attrWidth = Number.parseFloat(clone.getAttribute("width") ?? "");
  const attrHeight = Number.parseFloat(clone.getAttribute("height") ?? "");
  const width = Number.isFinite(attrWidth) && attrWidth > 0 ? attrWidth : rect.width;
  const height = Number.isFinite(attrHeight) && attrHeight > 0 ? attrHeight : rect.height;
  if (!clone.getAttribute("viewBox") && width > 0 && height > 0) {
    clone.setAttribute("viewBox", `0 0 ${width} ${height}`);
  }
  clone.removeAttribute("style");
  clone.removeAttribute("width");
  clone.removeAttribute("height");
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.setAttribute("preserveAspectRatio", "xMidYMid meet");
  clone.setAttribute("role", "img");
  if (title) clone.setAttribute("aria-label", title);
  return clone.outerHTML;
}

function scoreColor(score: number | null): string {
  if (score === null) return "#9ca3af";
  return score >= 80 ? "#16a34a" : score >= 60 ? "#d97706" : "#e03e3e";
}

function cards(metrics: Metric[]): string {
  if (!metrics.length) return "";
  const cells = metrics
    .map(
      (m) =>
        `<div class="kv"><span>${escapeHtml(m.label)}</span><b>${escapeHtml(m.value)}</b></div>`,
    )
    .join("");
  return `<div class="kv-grid">${cells}</div>`;
}

function metricGrid(chapter: Chapter): string {
  const summary = chapter.summary
    ? `<p class="summary">${escapeHtml(chapter.summary)}</p>`
    : "";
  const groups = (chapter.groups ?? [])
    .map(
      (group) =>
        `<div class="group"><div class="group-head"><h4>${escapeHtml(group.title)}</h4>${
          group.caption ? `<span>${escapeHtml(group.caption)}</span>` : ""
        }</div>${cards(group.metrics)}</div>`,
    )
    .join("");
  return `${summary}${cards(chapter.metrics)}${groups}`;
}

/**
 * Every row of every chapter table, in the same column order as the screen.
 *
 * The on-screen table shows 10 rows per page and one line per cell; the export is the archival
 * form, so it prints the complete table and wraps cell text instead of truncating it.
 */
function chapterTables(chapter: Chapter): string {
  // `tables` is the multi-table form (WAL/VACUUM); `table` remains the single-table form used by
  // every other chapter and by reports written before the field existed.
  const tables = chapter.tables ?? (chapter.table ? [chapter.table] : []);
  return tables
    .filter((table) => table && table.rows.length)
    .map((table) => {
      const head = table.columns.map((c) => `<th>${escapeHtml(c)}</th>`).join("");
      const body = table.rows
        .map(
          (row) =>
            `<tr>${table.columns
              .map((_, i) => `<td>${escapeHtml(row.cells[i] ?? "—")}</td>`)
              .join("")}</tr>`,
        )
        .join("");
      return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
    })
    .join("");
}

function chapterSection(chapter: Chapter, index: number, total: number): string {
  const label = STATUS_LABEL[chapter.status];
  const tone = STATUS_TONE[chapter.status];
  const note =
    chapter.status === "NO_DATA"
      ? `<p class="note warn">本次无数据：${escapeHtml(chapter.note ?? "未采集到证据。")}</p>`
      : chapter.note
        ? `<p class="note">${escapeHtml(chapter.note)}</p>`
        : "";
  return `<section class="chapter">
  <h2><span class="idx">${index + 1} / ${total}</span>${escapeHtml(chapter.title)}
    <span class="status" style="color:${tone};border-color:${tone}">${label}</span></h2>
  ${metricGrid(chapter)}
  ${chapterTables(chapter)}
  ${note}
</section>`;
}

function chartFigure(chart: ChartCapture): string {
  return `<figure class="chart">
  <figcaption>${escapeHtml(chart.title)}</figcaption>
  ${chart.svg}
</figure>`;
}

/**
 * Builds the export document.
 *
 * A report that failed collection still exports: the failure and the reason are the evidence an
 * operator needs to attach when escalating, and suppressing the file would leave them with nothing.
 */
export function buildReportHtml(
  report: InspectionReport,
  charts: ChartCapture[] = [],
): string {
  const { meta, counts } = report;
  const total = report.chapters.length;
  const toc = report.chapters
    .map(
      (c, i) =>
        `<li><span class="toc-idx">${i + 1}</span>${escapeHtml(c.title)}<span class="toc-status" style="color:${STATUS_TONE[c.status]}">${STATUS_LABEL[c.status]}</span></li>`,
    )
    .join("");
  const sections = report.chapters.map((c, i) => chapterSection(c, i, total)).join("\n");
  const summary = [
    ["严重", counts.severe, STATUS_TONE.SEVERE],
    ["警告", counts.warning, STATUS_TONE.WARNING],
    ["正常", counts.normal, STATUS_TONE.NORMAL],
    ["无数据", counts.noData, STATUS_TONE.NO_DATA],
  ]
    .map(
      ([label, value, tone]) =>
        `<div class="stat"><span>${label}</span><b style="color:${tone}">${value}</b></div>`,
    )
    .join("");

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(meta.title)} · ${escapeHtml(meta.instance)} · ${escapeHtml(meta.generatedAt)}</title>
<style>
:root{color-scheme:light}
*{box-sizing:border-box}
body{margin:0;background:#f5f4f0;color:#1c1917;font:13px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.page{max-width:1080px;margin:0 auto;padding:28px 32px 40px;background:#fff}
header{display:flex;align-items:flex-start;justify-content:space-between;gap:24px;border-bottom:2px solid #f47421;padding-bottom:14px}
h1{margin:0;font-size:22px;letter-spacing:.5px}
.meta{margin-top:6px;color:#6b6a67;font-size:12px;display:flex;flex-wrap:wrap;gap:14px}
.score{text-align:right;white-space:nowrap}
.score span{display:block;color:#8a8986;font-size:12px}
.score b{font-size:30px;font-weight:700;line-height:1.1}
.score i{font-style:normal;color:#9ca3af;font-size:12px}
.stats{display:flex;gap:10px;flex-wrap:wrap;margin:16px 0 4px}
.stat{border:1px solid #e8e7e3;border-radius:8px;padding:8px 14px;min-width:92px}
.stat span{display:block;color:#8a8986;font-size:11px}
.stat b{font-size:18px}
.toc{margin:18px 0 6px;padding:14px 18px;border:1px solid #e8e7e3;border-radius:10px;background:#faf9f7}
.toc h2{margin:0 0 8px;font-size:13px;color:#6b6a67;font-weight:600}
.toc ol{margin:0;padding-left:0;list-style:none;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:2px 24px}
.toc li{display:flex;align-items:center;gap:8px;font-size:12px;border-bottom:1px dashed #efece7;padding:3px 0}
.toc-idx{color:#9ca3af;font-variant-numeric:tabular-nums;width:18px}
.toc-status{margin-left:auto;font-size:11px}
.block-title{margin:18px 0 8px;font-size:13px;color:#6b6a67;font-weight:600;letter-spacing:.2px}
.charts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;margin:0 0 18px}
.chart{margin:0;border:1px solid #e8e7e3;border-radius:10px;padding:10px 12px;background:#fff;
  overflow:hidden;break-inside:avoid}
.chart figcaption{margin-bottom:6px;font-size:12px;font-weight:600;color:#3d3935}
/* The captured svg is flow content: zrender's absolute positioning would stack every chart. */
.chart svg{position:static !important;width:100%;height:auto;max-width:100%;display:block;margin:0 auto}
.chapter{border-top:1px solid #e8e7e3;padding:14px 0 6px}
.chapter h2{margin:0 0 10px;font-size:15px;display:flex;align-items:center;gap:10px}
.chapter .idx{color:#9ca3af;font-size:11px;font-variant-numeric:tabular-nums;font-weight:500}
.status{margin-left:auto;font-size:11px;border:1px solid;border-radius:999px;padding:0 8px;line-height:18px}
.summary{margin:8px 0 2px;padding:7px 11px;border-radius:8px;background:#faf9f7;color:#6b6a67;font-size:11px;line-height:1.6}
.kv-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px;margin:8px 0 10px}
.kv{display:flex;flex-direction:column;gap:2px;background:#faf9f7;border:1px solid #efece7;border-radius:8px;padding:7px 10px}
.kv span{color:#6b6a67;font-size:11px}
.kv b{font-weight:600;font-size:12px;word-break:break-word}
.group{margin:12px 0 4px;break-inside:avoid}
.group-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;border-bottom:1px solid #e8e7e3;padding-bottom:3px}
.group-head h4{margin:0;font-size:11px;font-weight:600;color:#6b6a67}
.group-head span{color:#a8a29e;font-size:10px;font-variant-numeric:tabular-nums}
table{width:100%;border-collapse:collapse;margin:6px 0 10px;font-size:12px}
th,td{border:1px solid #e8e7e3;padding:6px 8px;text-align:left;vertical-align:top;word-break:break-word}
th{background:#faf9f7;color:#57534e;font-weight:600}
.note{margin:6px 0 0;color:#6b6a67;font-size:12px}
.note.warn{color:#9a6700;background:#fff8e9;border:1px solid #f3e2b9;border-radius:6px;padding:6px 10px}
footer{margin-top:22px;padding-top:12px;border-top:1px solid #e8e7e3;color:#a8a29e;font-size:11px}
@media print{
  body{background:#fff}
  .page{max-width:none;padding:0}
  .chapter{break-inside:avoid}
  .chart{break-inside:avoid}
  @page{size:A4;margin:14mm}
}
</style>
</head>
<body>
<div class="page">
<header>
  <div>
    <h1>${escapeHtml(meta.title)}</h1>
    <div class="meta">
      <span>实例：${escapeHtml(meta.instance)}</span>
      <span>生成时间：${escapeHtml(meta.generatedAt)}</span>
      <span>执行方式：${escapeHtml(meta.source)}</span>
      ${report.coverage === null ? "" : `<span>数据覆盖：${report.coverage}%</span>`}
    </div>
  </div>
  <div class="score"><span>健康评分</span><b style="color:${scoreColor(report.score)}">${report.score ?? "—"}</b>${report.score === null ? "" : "<i>/100</i>"}</div>
</header>
<div class="stats">${summary}</div>
<div class="toc"><h2>报告目录</h2><ol>${toc}</ol></div>
${
  charts.length
    ? `<h2 class="block-title">图表</h2><div class="charts">${charts.map(chartFigure).join("\n")}</div>`
    : ""
}
${sections}
<footer>
  本报告由 HGDB 智能工作台导出。数值来自执行时对实例的一次性只读采样；趋势曲线来自报告生成前 1 小时的平台监控采样。
  未采集到的检查项按原始状态显示，未以模拟数据补齐。导出时间：${escapeHtml(new Date().toLocaleString("zh-CN", { hour12: false }))}
</footer>
</div>
</body>
</html>`;
}

/** `hgdb-patrol-<instance>-<yyyyMMdd-HHmm>.html`, with the instance part made filename-safe. */
export function reportFileName(report: InspectionReport): string {
  const at = report.meta.generatedAtIso ? new Date(report.meta.generatedAtIso) : new Date();
  const stamp = Number.isFinite(at.getTime())
    ? `${at.getFullYear()}${String(at.getMonth() + 1).padStart(2, "0")}${String(
        at.getDate(),
      ).padStart(2, "0")}-${String(at.getHours()).padStart(2, "0")}${String(
        at.getMinutes(),
      ).padStart(2, "0")}`
    : "report";
  const instance = (report.meta.instance || "instance")
    .replace(/[^\w\u4e00-\u9fa5.-]+/g, "-")
    // ".." in a download name is meaningless at best and a traversal-looking name at worst.
    .replace(/[.-]{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 40);
  return `hgdb-patrol-${instance || "instance"}-${stamp}.html`;
}

/** Triggers the browser download. The object URL is revoked after the click is dispatched. */
export function downloadReportHtml(
  report: InspectionReport,
  charts: ChartCapture[] = [],
): void {
  const html = buildReportHtml(report, charts);
  const url = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = reportFileName(report);
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Revoking synchronously can cancel the download in some browsers; one tick is enough.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}