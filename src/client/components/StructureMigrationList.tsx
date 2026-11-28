/**
 * 结构迁移任务列表：从改写报告生成的批量发布计划（GET /rewrite/migrations）。
 *
 * 与「改写任务」并列且相互解耦的任务线：结构迁移有自己的列表、自己的报告
 * （GET /rewrite/migrations/{id}/report：冻结步骤 + 目标库实际执行结果），
 * 不借用改写任务的报告。执行复用既有 /rewrite/deployments 端点；
 * 列表只呈现真实计划行，不在前端推断或补齐状态（18 节：服务端分页 + keyword 过滤）。
 */
import React, { useCallback, useEffect, useState } from "react";
import { request } from "../api.ts";
import { objectTypeLabel, sortObjectTypes, stageLabel } from "../objectTypes.ts";
import type { WorkspaceState } from "../useWorkspace.tsx";
import { SqlCodeBlock } from "./SqlCodeBlock.tsx";

const MIGRATION_PAGE_SIZE = 10;

/** One row of GET /rewrite/migrations（与后端 MigrationTaskItem 对齐）。 */
export interface MigrationTaskRow {
  planId: string;
  taskId: string;
  taskName: string;
  targetDatasourceId: string;
  targetDatasourceName: string;
  targetDatasourceType: string;
  targetSchema: string;
  itemCount: number;
  status: string;
  createdAt: string;
  expectedVersion: number;
  revisionId: string;
  ddlHash: string;
}

/** 结构迁移任务自己的报告（GET /rewrite/migrations/{id}/report）。 */
interface MigrationStepRow {
  ordinal: number;
  /** 冻结步骤的对象类型（后端由 kind 归一化而来）。 */
  objectType?: string;
  kind: string;
  stage: string;
  /** 仅详情接口返回：冻结的 DDL 正文与摘要、依赖对象。 */
  sql?: string | null;
  sqlSha256?: string | null;
  dependsOn?: string[];
  objectSchema: string;
  objectName: string;
  status: string;
  errorCode: string | null;
  errorMessage: string | null;
  executedAt: string | null;
}

interface MigrationTaskReport extends MigrationTaskRow {
  steps: MigrationStepRow[];
  /** 过滤后的步骤总数；旧报告响应没有该字段时退回 itemCount。 */
  stepsTotal?: number;
  typeCounts?: Record<string, number>;
  ok: number;
  failed: number;
  notAttempted: number;
}

/** scope 状态 → 展示标签；WAIT_APPROVAL/APPROVED 仅为兼容历史数据。 */
const STATUS: Record<string, { label: string; cls: string }> = {
  READY: { label: "待执行", cls: "warn" },
  WAIT_APPROVAL: { label: "待执行", cls: "warn" },
  APPROVED: { label: "待执行", cls: "warn" },
  SUCCEEDED: { label: "成功", cls: "ok" },
  ROLLED_BACK: { label: "已回滚", cls: "risk" },
  UNKNOWN_OUTCOME: { label: "结果未确认", cls: "risk" },
};

/** 可直接执行的状态；历史计划没有 READY，仍允许执行。 */
const EXECUTABLE = new Set(["READY", "WAIT_APPROVAL", "APPROVED"]);

function statusOf(status: string) {
  return STATUS[status] ?? { label: status || "—", cls: "neutral" };
}

/** 执行步骤状态 → 展示标签。 */
const STEP_STATUS: Record<string, { label: string; cls: string }> = {
  PENDING: { label: "待执行", cls: "neutral" },
  SUCCEEDED: { label: "成功", cls: "ok" },
  FAILED: { label: "失败", cls: "risk" },
  ROLLED_BACK: { label: "已回滚", cls: "risk" },
  UNKNOWN: { label: "结果未确认", cls: "risk" },
  NOT_ATTEMPTED: { label: "未执行", cls: "neutral" },
};

function stepStatusOf(status: string) {
  return STEP_STATUS[status] ?? { label: status || "—", cls: "neutral" };
}

/** created_at 到分；后端已是 UTC ISO 字符串，直接取前 16 位展示。 */
function shortTime(value: string | null): string {
  if (!value) return "—";
  return value.slice(0, 16).replace("T", " ");
}

export function StructureMigrationList({
  state,
  refreshToken = 0,
}: {
  state: WorkspaceState;
  /** 改写报告里生成新任务后递增：列表回第一页并重新读取。 */
  refreshToken?: number;
}) {
  const { act, busy, setNotice } = state;
  const [rows, setRows] = useState<MigrationTaskRow[] | null>(null);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(MIGRATION_PAGE_SIZE);
  /** 服务端按计划 ID / 来源任务 / 任务名 / 目标库名模糊匹配；回车提交。 */
  const [keyword, setKeyword] = useState("");
  /** 列表读取失败单独提示；写操作失败走全局弹窗。 */
  const [error, setError] = useState("");
  /** 结构迁移任务自己的报告；null 为关闭。 */
  const [report, setReport] = useState<MigrationTaskReport | null>(null);
  const [reportLoading, setReportLoading] = useState(false);
  /** 报告数据与筛选分离：切换筛选/翻页不会丢当前任务标识。 */
  const [reportPlanId, setReportPlanId] = useState("");
  const [reportKeyword, setReportKeyword] = useState("");
  const [reportObjectType, setReportObjectType] = useState("");
  const [reportStepsPage, setReportStepsPage] = useState(0);
  const [reportStepsPageSize, setReportStepsPageSize] = useState(10);
  /** 执行完成后直接重读当前筛选下的步骤。 */
  const [reportReload, setReportReload] = useState(0);
  /** 打开的步骤详情（按 ordinal 单取，含冻结 DDL）；null 为关闭。 */
  const [stepDetail, setStepDetail] = useState<MigrationStepRow | null>(null);
  const [stepLoading, setStepLoading] = useState(false);
  /** 删除确认：值为待删除的 planId，第一次点击只换成确认按钮。 */
  const [confirming, setConfirming] = useState<string>("");
  /**
   * 多选集合（批量删除用）。只存 planId：plan 行随刷新整体替换，存整行会指向已失效对象。
   * 跨页保留勾选，用户可以先在这一页勾几条、翻页再勾几条，最后一次性删除。
   */
  const [selectedPlans, setSelectedPlans] = useState<string[]>([]);
  /** 批量删除的二次确认开关。 */
  const [batchConfirm, setBatchConfirm] = useState(false);
  /** 批量删除进行中的进度。 */
  const [batchBusy, setBatchBusy] = useState<{ done: number; total: number } | null>(null);

  const load = useCallback(
    async (next = page, overrideKeyword = keyword, overrideSize = pageSize) => {
      const params = new URLSearchParams({
        page: String(next),
        pageSize: String(overrideSize),
      });
      if (overrideKeyword.trim()) params.set("keyword", overrideKeyword.trim());
      try {
        const data = await request<{ items?: MigrationTaskRow[]; total?: number }>(
          `/rewrite/migrations?${params.toString()}`,
        );
        let items = data.items ?? [];
        const count = data.total ?? items.length;
        let effective = next;
        // 末页被删空时回退到最后一页有数据的位置（18 节）。
        if (!items.length && next > 0 && count > 0) {
          const last = Math.max(0, Math.ceil(count / overrideSize) - 1);
          if (last !== next) {
            effective = last;
            params.set("page", String(last));
            const retry = await request<{ items?: MigrationTaskRow[]; total?: number }>(
              `/rewrite/migrations?${params.toString()}`,
            );
            items = retry.items ?? [];
          }
        }
        setRows(items);
        setTotal(count);
        setPage(effective);
        setError("");
      } catch (failure) {
        setRows([]);
        setTotal(0);
        setError(
          `结构迁移任务读取失败：${
            failure instanceof Error ? failure.message : String(failure)
          }`,
        );
      }
    },
    [keyword, page, pageSize],
  );

  useEffect(() => {
    void load(0);
    // refreshToken 变化（新建任务 / 外部刷新）回到第一页重读。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshToken]);

  const execute = (planId: string, expectedVersion: number) =>
    act(async () => {
      const outcome = await request<{ status?: string }>(
        "/rewrite/deployments",
        "POST",
        { planId, expectedVersion },
        `deploy-${Date.now()}`,
      );
      setNotice(
        outcome?.status === "SUCCEEDED"
          ? "结构已发布到目标库"
          : `发布完成（${outcome?.status ?? "未知状态"}）`,
      );
      await load();
      if (report?.planId === planId) void openReport(planId, true);
    });

  /** 删除未执行的迁移任务（后端对已执行的返回 INVALID_STATE）。 */
  const remove = (planId: string) =>
    act(async () => {
      await request(`/rewrite/migrations/${encodeURIComponent(planId)}`, "DELETE");
      if (report?.planId === planId) closeReport();
      setConfirming("");
      setNotice("迁移任务已删除");
      await load();
    });

  /**
   * 批量删除选中的结构迁移任务。
   *
   * <p>后端只有单条 DELETE，这里串行调用：迁移任务的删除会级联清理 deployment_step /
   * deployment_plan_scope，并发删除同一批容易互相踩到这些子表，串行的确定性更重要。
   * 已执行的任务后端返回 INVALID_STATE，属于预期内的「删不掉」——把这类失败原因如实带出来，
   * 而不是笼统报「批量删除失败」，否则用户会一直重试同一个必然失败的项。
   */
  const removeSelected = () =>
    act(async () => {
      const ids = [...selectedPlans];
      if (!ids.length) return;
      setBatchBusy({ done: 0, total: ids.length });
      const failed: string[] = [];
      let executedBlocked = 0;
      let done = 0;
      for (const id of ids) {
        try {
          await request(`/rewrite/migrations/${encodeURIComponent(id)}`, "DELETE");
          if (report?.planId === id) closeReport();
        } catch (failure) {
          failed.push(id);
          if ((failure as { code?: string })?.code === "INVALID_STATE") executedBlocked += 1;
        }
        done += 1;
        setBatchBusy({ done, total: ids.length });
      }
      setBatchBusy(null);
      setBatchConfirm(false);
      setSelectedPlans(failed);
      await load();
      setNotice(
        failed.length
          ? `已删除 ${ids.length - failed.length} 个，${failed.length} 个未删除` +
              (executedBlocked ? `（其中 ${executedBlocked} 个已执行，审计记录不可删）` : "")
          : `已删除 ${ids.length} 个迁移任务`,
      );
    });

  /**
   * 打开结构迁移任务自己的报告；silent 时保留当前筛选，只重读步骤（执行后更新结果）。
   */
  function openReport(planId: string, silent = false) {
    if (!silent) {
      setReportLoading(true);
      setReport(null);
      setReportPlanId(planId);
      setReportKeyword("");
      setReportObjectType("");
      setReportStepsPage(0);
    }
    setReportReload((n) => n + 1);
  }

  function closeReport() {
    setReport(null);
    setReportPlanId("");
    setReportLoading(false);
  }

  /**
   * 打开某个冻结步骤的详情。
   *
   * <p>列表为了可读性不带 DDL 正文，详情按 ordinal 单取：几百个步骤的计划不该为了看一眼脚本
   * 回传整份 SQL。读到的就是冻结进计划的那一份，执行时逐字重放。
   */
  async function openStep(ordinal: number) {
    if (!reportPlanId) return;
    setStepLoading(true);
    setStepDetail(null);
    try {
      const detail = await request<MigrationStepRow>(
        `/rewrite/migrations/${encodeURIComponent(reportPlanId)}/steps/${ordinal}`,
      );
      setStepDetail(detail);
    } catch (failure) {
      setError(
        `步骤详情读取失败：${failure instanceof Error ? failure.message : String(failure)}`,
      );
    } finally {
      setStepLoading(false);
    }
  }

  /**
   * 总览「结构迁移未执行」点进来的计划：直接打开该计划的报告，并消费掉这次深链。
   * 只打开报告，不改当前列表的筛选与分页——用户返回列表时看到的是自己原来的位置。
   */
  useEffect(() => {
    const focus = state.focusMigration;
    if (!focus) return;
    state.setFocusMigration(null);
    openReport(focus);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.focusMigration]);

  /** 报告步骤按对象名/模式与对象类型在服务端过滤、分页；total 只以响应为准。 */
  useEffect(() => {
    if (!reportPlanId) return;
    let alive = true;
    const base = new URLSearchParams({
      page: String(reportStepsPage),
      pageSize: String(reportStepsPageSize),
    });
    if (reportKeyword.trim()) base.set("keyword", reportKeyword.trim());
    if (reportObjectType) base.set("objectType", reportObjectType);
    const fetchPage = (pageNo: number) => {
      const params = new URLSearchParams(base);
      params.set("page", String(pageNo));
      return request<MigrationTaskReport>(
        `/rewrite/migrations/${encodeURIComponent(reportPlanId)}/report?${params.toString()}`,
      );
    };
    const handle = window.setTimeout(() => {
      void (async () => {
        try {
          let data = await fetchPage(reportStepsPage);
          const total = data.stepsTotal ?? data.steps?.length ?? 0;
          let effective = reportStepsPage;
          if (!(data.steps ?? []).length && reportStepsPage > 0 && total > 0) {
            effective = Math.max(0, Math.ceil(total / reportStepsPageSize) - 1);
            if (effective !== reportStepsPage) data = await fetchPage(effective);
          }
          if (!alive) return;
          setReport(data);
          setReportStepsPage(effective);
        } catch (failure) {
          if (alive)
            setError(
              `迁移任务报告读取失败：${
                failure instanceof Error ? failure.message : String(failure)
              }`,
            );
        } finally {
          if (alive) setReportLoading(false);
        }
      })();
    }, reportKeyword.trim() ? 250 : 0);
    return () => {
      alive = false;
      window.clearTimeout(handle);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reportPlanId, reportKeyword, reportObjectType, reportStepsPage, reportStepsPageSize, reportReload]);

  const stepsTotal = report?.stepsTotal ?? report?.steps.length ?? 0;
  const stepsPageCount = Math.max(1, Math.ceil(stepsTotal / reportStepsPageSize));
  const stepsActivePage = Math.min(reportStepsPage, stepsPageCount - 1);

  return (
    <section aria-label="结构迁移任务列表">
      {error && (
        <div className="rw-mig-error" role="alert">
          {error}
        </div>
      )}
      <div className="rw-task-tools rw-mig-tools">
        <div className="rw-search rw-task-search">
          <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
            <circle cx="7" cy="7" r="4.4" fill="none" stroke="currentColor" strokeWidth="1.4" />
            <path d="m10.4 10.4 3 3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
          <input
            type="text"
            aria-label="搜索迁移任务"
            placeholder="搜索任务名 / 目标库 / 计划 ID"
            value={keyword}
            disabled={busy}
            maxLength={100}
            onChange={(e) => setKeyword(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void load(0);
              if (e.key === "Escape") {
                setKeyword("");
                void load(0, "");
              }
            }}
          />
          {keyword && (
            <button
              type="button"
              className="rw-search-clear"
              aria-label="清空迁移任务搜索"
              disabled={busy}
              onClick={() => {
                setKeyword("");
                void load(0, "");
              }}
            >
              ×
            </button>
          )}
        </div>
        <button
          className="rw-btn rw-refresh"
          aria-label="刷新迁移任务"
          title="刷新迁移任务列表"
          disabled={busy}
          onClick={() => void load(0)}
        >
          <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
            <path
              d="M13.2 7.2a5.2 5.2 0 1 1-1.6-3.4M13.2 3.2v3.6H9.6"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          刷新
        </button>
      </div>
      <div className="table-wrap rw-task-table-wrap">
        <table className="rw-task-table rw-mig-table">
          <thead>
            <tr>
              <th style={{ width: 36 }}>
                {/* 全选只作用于当前页；跨页勾选靠逐行累积。 */}
                <input
                  type="checkbox"
                  aria-label="全选当前页迁移任务"
                  checked={
                    (rows ?? []).length > 0 &&
                    (rows ?? []).every((r) => selectedPlans.includes(r.planId))
                  }
                  ref={(el) => {
                    const list = rows ?? [];
                    if (el)
                      el.indeterminate =
                        list.some((r) => selectedPlans.includes(r.planId)) &&
                        !list.every((r) => selectedPlans.includes(r.planId));
                  }}
                  onChange={(e) => {
                    const ids = (rows ?? []).map((r) => r.planId);
                    setSelectedPlans(
                      e.target.checked
                        ? [...new Set([...selectedPlans, ...ids])]
                        : selectedPlans.filter((id) => !ids.includes(id)),
                    );
                  }}
                />
              </th>
              <th style={{ width: 150 }}>任务</th>
              <th style={{ width: 168 }}>来源改写任务</th>
              <th style={{ width: 170 }}>目标库</th>
              <th style={{ width: 110 }}>目标模式</th>
              <th style={{ width: 52 }}>对象</th>
              <th style={{ width: 92 }}>状态</th>
              <th style={{ width: 140 }}>创建时间</th>
              <th style={{ width: 186 }}>操作</th>
            </tr>
          </thead>
          <tbody>
            {(rows ?? []).map((row) => {
              const status = statusOf(row.status);
              return (
                <tr key={row.planId}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`选择迁移任务 ${row.planId.slice(0, 8)}`}
                      checked={selectedPlans.includes(row.planId)}
                      onChange={(e) =>
                        setSelectedPlans(
                          e.target.checked
                            ? [...new Set([...selectedPlans, row.planId])]
                            : selectedPlans.filter((id) => id !== row.planId),
                        )
                      }
                    />
                  </td>
                  <td>
                    <strong className="rw-task-name" title={row.planId}>
                      迁移任务 {row.planId.slice(0, 8)}
                    </strong>
                    <div className="rw-task-sub">结构发布 · 生成后可直接执行</div>
                  </td>
                  <td>
                    <div className="rw-task-name" title={row.taskName || row.taskId}>
                      {row.taskName || row.taskId.slice(0, 8)}
                    </div>
                    <div className="rw-task-sub">{row.taskId.slice(0, 8)}</div>
                  </td>
                  <td>
                    <div className="rw-task-name" title={row.targetDatasourceName}>
                      {row.targetDatasourceName || row.targetDatasourceId}
                    </div>
                    <div className="rw-task-sub">{row.targetDatasourceType || "—"}</div>
                  </td>
                  <td className="mono">{row.targetSchema || "—"}</td>
                  <td>{row.itemCount}</td>
                  <td>
                    <span className={`rw-chip ${status.cls}`}>{status.label}</span>
                  </td>
                  <td>{shortTime(row.createdAt)}</td>
                  <td>
                    <div className="rw-mig-actions">
                      <button
                        className="rw-btn rw-xs rw-quiet"
                        disabled={busy}
                        onClick={() => void openReport(row.planId)}
                      >
                        报告
                      </button>
                      {EXECUTABLE.has(row.status) && (
                        <button
                          className="rw-btn rw-xs rw-primary"
                          disabled={busy}
                          title="按冻结顺序在目标库创建对象；已有同名对象会整体失败"
                          onClick={() => execute(row.planId, row.expectedVersion)}
                        >
                          执行
                        </button>
                      )}
                      {confirming === row.planId ? (
                        <>
                          <button
                            className="rw-btn rw-xs rw-danger-text"
                            disabled={busy}
                            title="删除计划、冻结步骤与仅被本计划引用的计划版本"
                            onClick={() => remove(row.planId)}
                          >
                            确认删除
                          </button>
                          <button
                            className="rw-btn rw-xs rw-quiet"
                            disabled={busy}
                            onClick={() => setConfirming("")}
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <button
                          className="rw-btn rw-xs rw-quiet rw-danger-text"
                          disabled={busy}
                          title="仅未执行的迁移任务可删除；已执行的是审计证据"
                          onClick={() => setConfirming(row.planId)}
                        >
                          删除
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
            {rows !== null && !rows.length && (
              <tr>
                <td colSpan={9}>
                  <div className="rw-task-empty">
                    <strong>{keyword ? "没有匹配的迁移任务" : "暂无结构迁移任务"}</strong>
                    <span>
                      {keyword
                        ? "换个任务名 / 目标库名 / 计划 ID 再试，或清空搜索"
                        : "在改写任务报告里勾选对象，点「生成结构迁移任务」"}
                    </span>
                  </div>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {selectedPlans.length > 0 && (
        <div className="rw-batch-bar" role="region" aria-label="迁移任务批量操作">
          {batchConfirm ? (
            <>
              <span className="rw-batch-count">
                确认删除选中的 <strong>{selectedPlans.length}</strong> 个迁移任务？仅未执行的可以删除。
              </span>
              <div className="grow" />
              <button
                className="rw-btn rw-xs rw-danger"
                disabled={busy || batchBusy != null}
                onClick={() => void removeSelected()}
              >
                {batchBusy ? `删除中 ${batchBusy.done}/${batchBusy.total}` : "确认批量删除"}
              </button>
              <button
                className="rw-btn rw-xs rw-quiet"
                disabled={batchBusy != null}
                onClick={() => setBatchConfirm(false)}
              >
                取消
              </button>
            </>
          ) : (
            <>
              <span className="rw-batch-count">
                已选 <strong>{selectedPlans.length}</strong> 个迁移任务
              </span>
              <div className="grow" />
              <button className="rw-btn rw-xs rw-quiet" onClick={() => setSelectedPlans([])}>
                取消选择
              </button>
              <button
                className="rw-btn rw-xs rw-quiet rw-danger-text"
                onClick={() => setBatchConfirm(true)}
              >
                批量删除
              </button>
            </>
          )}
        </div>
      )}
      <footer className="rw-task-foot">
        <span className="rw-foot-meta">结构发布生成后即可执行；按冻结顺序整体提交</span>
        <div className="grow" />
        <label className="rw-pagesize">
          每页
          <select
            aria-label="迁移任务每页条数"
            value={pageSize}
            disabled={busy}
            onChange={(e) => {
              const size = Number(e.target.value);
              setPageSize(size);
              void load(0, undefined, size);
            }}
          >
            <option value={10}>10</option>
            <option value={20}>20</option>
            <option value={50}>50</option>
          </select>
        </label>
        <button
          className="rw-btn rw-xs"
          disabled={busy || page === 0}
          onClick={() => void load(page - 1)}
        >
          上一页
        </button>
        <span className="rw-page">
          第 {page + 1} / {Math.max(1, Math.ceil(total / pageSize))} 页
        </span>
        <button
          className="rw-btn rw-xs"
          disabled={busy || (page + 1) * pageSize >= total}
          onClick={() => void load(page + 1)}
        >
          下一页
        </button>
      </footer>

      {reportLoading && (
        <div className="rw-mask" role="presentation">
          <div className="rw-modal" role="dialog" aria-modal="true" aria-label="迁移任务报告">
            <div className="rw-modal-head">
              <h3>迁移任务报告</h3>
            </div>
            <div className="rw-modal-body">
              <p className="small-muted" style={{ padding: "16px 0" }}>
                正在读取迁移任务报告…
              </p>
            </div>
          </div>
        </div>
      )}

      {report && (
        <div
          className="rw-mask"
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeReport();
          }}
        >
          <div
            className="rw-modal"
            role="dialog"
            aria-modal="true"
            aria-label="结构迁移任务报告"
          >
            <div className="rw-modal-head">
              <div>
                <h3>迁移任务 {report.planId.slice(0, 8)}</h3>
                <div className="small-muted">
                  {report.targetDatasourceName || report.targetDatasourceId}
                  {report.targetDatasourceType ? ` · ${report.targetDatasourceType}` : ""} ·
                  模式 {report.targetSchema || "—"} · 创建于 {shortTime(report.createdAt)}
                </div>
              </div>
              <button
                className="mini-link"
                aria-label="关闭迁移任务报告"
                onClick={closeReport}
              >
                ✕
              </button>
            </div>
            <div className="rw-modal-body">
              <div className="rw-modal-stats">
                <span>
                  对象数 <b>{report.stepsTotal ?? report.itemCount}</b>
                </span>
                <span>
                  成功 <b className="ok">{report.ok}</b>
                </span>
                <span>
                  失败 <b className="risk">{report.failed}</b>
                </span>
                <span>
                  未执行 <b className="warn">{report.notAttempted}</b>
                </span>
                <span>
                  状态{" "}
                  <b
                    className={
                      report.status === "SUCCEEDED"
                        ? "ok"
                        : EXECUTABLE.has(report.status)
                          ? ""
                          : "risk"
                    }
                  >
                    {statusOf(report.status).label}
                  </b>
                </span>
              </div>
              {/* 服务端过滤：对象名/模式关键字 + 对象类型；类型选项来自该计划冻结的真实步骤。 */}
              <div className="rw-modal-filters">
                <input
                  type="text"
                  aria-label="检索对象名称或模式"
                  placeholder="检索对象名称 / 模式"
                  value={reportKeyword}
                  onChange={(e) => {
                    setReportKeyword(e.target.value);
                    setReportStepsPage(0);
                  }}
                />
                <select
                  aria-label="迁移报告按对象类型筛选"
                  value={reportObjectType}
                  onChange={(e) => {
                    setReportObjectType(e.target.value);
                    setReportStepsPage(0);
                  }}
                >
                  <option value="">全部类型</option>
                  {sortObjectTypes(Object.keys(report.typeCounts ?? {})).map((type) => (
                    <option key={type} value={type}>
                      {objectTypeLabel(type)}（{report.typeCounts?.[type] ?? 0}）
                    </option>
                  ))}
                </select>
              </div>
              <div className="table-wrap rw-report-table">
                <table style={{ tableLayout: "fixed", width: "100%" }}>
                  <thead>
                    <tr>
                      <th style={{ width: 64 }}>顺序</th>
                      <th style={{ width: 96 }}>阶段</th>
                      <th style={{ width: 96 }}>对象类型</th>
                      <th>对象</th>
                      <th style={{ width: 104 }}>状态</th>
                      <th style={{ width: 200 }}>说明</th>
                      <th style={{ width: 76 }}>详情</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.steps.map((step) => {
                      const st = stepStatusOf(step.status);
                      return (
                        <tr key={step.ordinal} data-mig-step={step.ordinal}>
                          <td>{step.ordinal}</td>
                          <td title={step.stage}>{stageLabel(step.stage)}</td>
                          <td className="small-muted" title={step.objectType || step.kind || ""}>
                            {objectTypeLabel(step.objectType || step.kind)}
                          </td>
                          <td className="mono" title={`${step.objectSchema}.${step.objectName}`}>
                            {step.objectSchema}.{step.objectName}
                          </td>
                          <td>
                            <span className={`rw-chip ${st.cls}`}>{st.label}</span>
                          </td>
                          <td className="small-muted" title={step.errorMessage ?? step.errorCode ?? ""}>
                            {step.errorMessage ?? step.errorCode ?? "—"}
                          </td>
                          <td>
                            <button
                              className="btn xs"
                              disabled={busy}
                              onClick={() => void openStep(step.ordinal)}
                              aria-label={`查看第 ${step.ordinal} 步详情`}
                            >
                              查看
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                    {!report.steps.length && (
                      <tr>
                        <td colSpan={7}>
                          <div
                            className="small-muted"
                            style={{ padding: "16px 0", textAlign: "center" }}
                          >
                            没有匹配的冻结步骤
                          </div>
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              {/* 服务端分页：total 来自报告响应，筛选与翻页都重新读取真实步骤。 */}
              <div className="rw-report-pager">
                <label className="rw-pagesize">
                  每页
                  <select
                    aria-label="报告每页条数"
                    value={reportStepsPageSize}
                    disabled={busy || reportLoading}
                    onChange={(e) => {
                      setReportStepsPageSize(Number(e.target.value));
                      setReportStepsPage(0);
                    }}
                  >
                    <option value={10}>10</option>
                    <option value={20}>20</option>
                    <option value={50}>50</option>
                  </select>
                </label>
                <button
                  className="btn xs"
                  disabled={busy || reportLoading || stepsActivePage === 0}
                  onClick={() => setReportStepsPage(stepsActivePage - 1)}
                >
                  上一页
                </button>
                <span className="small-muted">
                  第 {stepsActivePage + 1} / {stepsPageCount} 页 · 共 {stepsTotal} 条
                </span>
                <button
                  className="btn xs"
                  disabled={busy || reportLoading || stepsActivePage + 1 >= stepsPageCount}
                  onClick={() => setReportStepsPage(stepsActivePage + 1)}
                >
                  下一页
                </button>
              </div>
            </div>
            <div className="rw-modal-foot">
              <span className="small-muted">
                冻结顺序即执行顺序；目标已有同名对象时整体失败（对象已存在）
              </span>
              <div style={{ flex: 1 }} />
              {EXECUTABLE.has(report.status) && (
                <button
                  className="btn sm primary"
                  disabled={busy}
                  onClick={() => execute(report.planId, report.expectedVersion)}
                >
                  执行
                </button>
              )}
              <button className="btn sm" disabled={busy} onClick={closeReport}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 加载中：与报告弹窗同骨架，避免点开后先闪一个空白遮罩。 */}
      {stepLoading && (
        <div className="rw-mask" role="presentation">
          <div className="rw-modal" role="dialog" aria-modal="true" aria-label="步骤详情">
            <div className="rw-modal-head">
              <h3>步骤详情</h3>
            </div>
            <div className="rw-modal-body">
              <p className="small-muted" style={{ padding: "16px 0" }}>
                正在读取冻结步骤…
              </p>
            </div>
          </div>
        </div>
      )}

      {/* 步骤详情：冻结 DDL 与属性。叠在报告之上，关闭后回到原报告与筛选位置。 */}
      {stepDetail && (
        <div
          className="rw-obj-mask"
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget) setStepDetail(null);
          }}
        >
          <div className="rw-obj-modal" role="dialog" aria-modal="true" aria-label="迁移步骤详情">
            <div className="rw-modal-head">
              <div>
                <h3>
                  {stepDetail.objectSchema ? `${stepDetail.objectSchema}.` : ""}
                  {stepDetail.objectName}
                </h3>
                <div className="small-muted">
                  第 {stepDetail.ordinal} 步 · {objectTypeLabel(stepDetail.objectType || stepDetail.kind)}
                  {stepStatusOf(stepDetail.status).label
                    ? ` · ${stepStatusOf(stepDetail.status).label}`
                    : ""}
                </div>
              </div>
              <button
                className="mini-link"
                aria-label="关闭步骤详情"
                onClick={() => setStepDetail(null)}
              >
                ✕
              </button>
            </div>
            <div className="rw-obj-body">
              <dl className="rw-detail-meta">
                <div>
                  <dt>对象类型</dt>
                  <dd>{objectTypeLabel(stepDetail.objectType || stepDetail.kind)}</dd>
                </div>
                <div>
                  <dt>执行阶段</dt>
                  <dd>{stageLabel(stepDetail.stage)}</dd>
                </div>
                <div>
                  <dt>状态</dt>
                  <dd>{stepStatusOf(stepDetail.status).label}</dd>
                </div>
                <div>
                  <dt>语句摘要</dt>
                  <dd className="mono" title={stepDetail.sqlSha256 ?? ""}>
                    {stepDetail.sqlSha256?.slice(0, 16) || "—"}
                  </dd>
                </div>
                <div>
                  <dt>执行时间</dt>
                  <dd>{shortTime(stepDetail.executedAt ?? null)}</dd>
                </div>
                <div>
                  <dt>错误码</dt>
                  <dd>{stepDetail.errorCode || "—"}</dd>
                </div>
                <div className="rw-detail-meta-wide">
                  <dt>依赖对象</dt>
                  <dd className="mono" title={(stepDetail.dependsOn ?? []).join(", ")}>
                    {(stepDetail.dependsOn ?? []).length
                      ? (stepDetail.dependsOn ?? []).join(", ")
                      : "无"}
                  </dd>
                </div>
              </dl>
              <div className="rw-detail">
                <div className="rw-detail-pane">
                  <div className="rw-detail-head">冻结 DDL（执行时逐字重放）</div>
                  {/* 高亮 + 可选格式化：冻结的是执行原文，格式化只改显示，不改这段文本。 */}
                  <SqlCodeBlock
                    sql={stepDetail.sql}
                    className="rw-detail-code"
                    ariaLabel="冻结 DDL"
                    emptyText="（该步骤没有记录 SQL）"
                  />
                </div>
              </div>
              {stepDetail.errorMessage && (
                <p className="small-muted" style={{ marginTop: 8 }}>
                  失败原因：{stepDetail.errorMessage}
                </p>
              )}
            </div>
            <div className="rw-modal-foot">
              <span className="small-muted">冻结顺序即执行顺序</span>
              <div style={{ flex: 1 }} />
              <button className="btn sm" disabled={busy} onClick={() => setStepDetail(null)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
