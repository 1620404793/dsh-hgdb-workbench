import React, { useEffect, useRef, useState } from "react";
import { type Row } from "../api.ts";
import type { WorkspaceState } from "../useWorkspace.tsx";
import { ReportViewer } from "../components/ReportViewer.tsx";
import { toReport } from "../reportData.ts";
import { supportsGovernance } from "../governance.ts";
import { collectChartSvgs, downloadReportHtml } from "../reportHtml.ts";

/** A scheduled run is named by its generation time, which is what the selector shows. */
function reportName(row: Row): string {
  const raw = String(row.created_at ?? "");
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) return raw || "未命名报告";
  return new Date(at).toLocaleString("zh-CN", { hour12: false });
}

function intervalLabel(minutes: number): string {
  if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60} 小时`;
  return `${minutes} 分钟`;
}

/**
 * The inspection page is a single report view. Reports are produced by the scheduled plan configured
 * in 配置中心 — there is no manual run — so the page's action is 导出报告: the archival HTML copy.
 */
export function InspectionTab({ state }: { state: WorkspaceState }) {
  const {
    selected,
    selectedSource,
    sources,
    reports,
    inspectionPicker,
    inspectionOn,
    managed,
    act,
  } = state;
  // Empty means "follow the newest report".
  const [pickedReport, setPickedReport] = useState("");
  const viewerRef = useRef<HTMLDivElement>(null);
  // The server already scopes by instance and paginates; filtering here would hide the fact that a
  // page is empty because the wrong instance was requested.
  const scoped = reports;
  // Switching instance must not keep pointing at a report that is no longer on screen.
  useEffect(() => setPickedReport(""), [selected]);
  const nameOf = (id: unknown) =>
    sources.find((source) => source.id === String(id ?? ""))?.name ?? "";
  // Inspection probes are PostgreSQL catalogue queries, so other engines have no switch to offer.
  const capable = supportsGovernance(selectedSource?.type);
  // Governance decides whether the scheduled plan will ever cover this instance.
  const governed = capable && Boolean(selected) && Boolean(inspectionOn[selected]);
  // Nothing is claimed before the configuration arrives: printing a default cadence and then
  // switching it to the real one reads as if the plan had changed.
  const plan = managed?.configuration;
  const scheduleOn = plan?.inspectionScheduleEnabled ?? true;
  const interval = plan?.inspectionIntervalMinutes ?? 60;

  const current =
    scoped.find((row) => String(row.id ?? "") === pickedReport) ?? scoped[0];
  // No report yet: an empty state, never a sample one. A fabricated report looks exactly like a
  // real one on screen — its health score and table sizes read as measurements of this instance —
  // so the page says what is missing and how a report comes to exist instead of drawing figures.
  const report = current
    ? toReport(current, nameOf(current.datasource_id) || nameOf(selected))
    : null;

  // Export is refused without a report: there is nothing to archive.
  const exportReport = () => {
    if (!current || !report) return;
    downloadReportHtml(report, collectChartSvgs(viewerRef.current));
  };

  return (
    <>
      <div className="hgdb-toolbar ins-toolbar">
        <div className="ins-cell">{inspectionPicker}</div>
        <span aria-hidden="true" className="ins-sep" />
        <div className="ins-cell">
          <label>
            巡检报告
            <select
              aria-label="巡检报告"
              value={current ? String(current.id ?? "") : ""}
              disabled={!scoped.length}
              onChange={(e) => setPickedReport(e.target.value)}
            >
              {scoped.length ? (
                scoped.map((row) => (
                  <option key={String(row.id ?? "")} value={String(row.id ?? "")}>
                    {reportName(row)}
                    {row.status === "FAILED" ? " · 失败" : ""}
                  </option>
                ))
              ) : (
                <option value="">{selected ? "该实例暂无巡检报告" : "暂无巡检报告"}</option>
              )}
            </select>
          </label>
        </div>
        <div className="ins-tail">
          {plan && (
            <span className="ins-schedule">
              {scheduleOn ? `定时巡检 · 每 ${intervalLabel(interval)}` : "定时巡检已停用"}
            </span>
          )}
          <button
            className="ins-export"
            disabled={!current}
            title={
              current
                ? "导出当前报告的完整 HTML（含图表与全部明细）"
                : "暂无可导出的报告，等待定时巡检生成"
            }
            onClick={exportReport}
          >
            导出报告
          </button>
        </div>
      </div>
      {selected && !governed && (
        // Stated next to the action, so the reason is visible without hovering a tooltip.
        <div className="ins-hint" role="status">
          {capable
            ? "该实例未开启巡检，定时巡检不会覆盖它。请到「数据源」页打开「开启巡检」。"
            : "该数据源类型本版本不支持巡检，仅覆盖 PostgreSQL/HGDB，不生成报告。"}
        </div>
      )}
      {!scheduleOn && (
        <div className="ins-hint" role="status">
          定时巡检已在配置中心停用，不会产生新报告；已生成的报告仍可查看和导出。
        </div>
      )}

      <div ref={viewerRef}>
        {report ? (
          <ReportViewer report={report} />
        ) : (
          <EmptyReport
            state={state}
            governed={governed}
            capable={capable}
            scheduleOn={scheduleOn}
            interval={interval}
          />
        )}
      </div>
    </>
  );
}

/**
 * Why there is no report, and what produces one.
 *
 * <p>The causes are separated because the remedy differs: no data source at all, none selected,
 * an engine this version cannot inspect, an instance outside the governed set (so no schedule will
 * ever cover it), a disabled schedule, or a schedule whose first tick has not finished yet.
 */
function EmptyReport({
  state,
  governed,
  capable,
  scheduleOn,
  interval,
}: {
  state: WorkspaceState;
  governed: boolean;
  capable: boolean;
  scheduleOn: boolean;
  interval: number;
}) {
  const { title, body } = !state.sources.length
    ? {
        title: "还没有数据源",
        body: "巡检报告由定时任务对已纳管的实例生成。请先在「数据源」页添加 PostgreSQL 或 HGDB 实例，并在编辑弹窗里打开「开启巡检」。",
      }
    : !state.selected
      ? {
          title: "请先选择要查看的实例",
          body: "在顶部选一个数据源，即可查看它的巡检报告。只有开启巡检的实例才会按计划生成报告。",
        }
      : !capable
        ? {
            title: "该数据源类型不生成巡检报告",
            body: "本版本只接入 PostgreSQL / HGDB 的实时巡检。其他类型的实例不会产生任何采集章节。",
          }
        : !governed
          ? {
              title: "该实例未开启巡检",
              body: "打开「数据源」页的「开启巡检」后，定时任务才会覆盖这个实例；未开启时直接调用接口也会被拒绝。",
            }
          : !scheduleOn
            ? {
                title: "定时巡检已停用",
                body: "配置中心停用了定时巡检，因此不会产生新报告。重新启用后，下一个周期就会生成第一份。",
              }
            : {
                title: "还没有生成报告",
                body: `定时巡检每 ${intervalLabel(interval)}对已纳管的实例采集一次并固化报告。首次运行尚未完成，或该实例刚开始纳管；等一个周期后刷新即可。`,
              };
  return (
    <div className="pr-empty-report" role="status">
      <h2>{title}</h2>
      <p>{body}</p>
    </div>
  );
}