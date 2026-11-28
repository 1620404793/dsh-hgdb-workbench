/**
 * 迁移任务列表（PR-02）：服务端分页 + 服务端检索。
 *
 * 列表只显示后端真实状态；`allowedActions`/`blockedActions` 决定按钮是否可用，
 * 前端不猜测“应该能执行”。
 */
import React, { useEffect, useState } from "react";
import type { Datasource } from "../../api.ts";
import { databaseNames } from "../../display.ts";
import { statusView } from "./ProductionTaskList.tsx";
import {
  cancelExecution,
  cloneTask,
  deleteTask,
  getExecution,
  getExecutionReport,
  listExecutions,
  listTasks,
  retryFailedTables,
  type ExecutionSummary,
  type TaskDetail,
} from "../../syncClient.ts";

const PAGE_SIZES = [10, 20, 50];
const STATUS_OPTIONS = [
  ["", "全部状态"],
  ["DRAFT", "草稿"],
  ["READY", "预检通过"],
  ["PRECHECK_FAILED", "预检失败"],
];

/** 执行回执状态 → 展示标签与配色；SKIPPED 是「目标已有同名对象被默认跳过」。 */
const RECEIPT_STATUS: Record<string, { label: string; tone: string }> = {
  SUCCEEDED: { label: "成功", tone: "ok" },
  SKIPPED: { label: "跳过", tone: "warn" },
  FAILED: { label: "失败", tone: "danger" },
  APPLIED: { label: "已应用", tone: "brand" },
  PENDING: { label: "待执行", tone: "ghost" },
};

function receiptStatus(status: string) {
  return RECEIPT_STATUS[status] ?? { label: status || "—", tone: "ghost" };
}

const REPORT_ACTION_OPTIONS = [
  ["", "全部操作"],
  ["CREATE_NEW", "新建目标表"],
  ["MATCH_EXISTING", "写入已有表"],
  ["OVERWRITE_RECREATE", "受控覆盖重建"],
  ["SKIP", "跳过"],
];

/**
 * 状态文案与配色统一走 {@link statusView}。
 *
 * <p>这个组件已不是产品入口（SyncTab 渲染的是 ProductionTaskList），但它的
 * 状态措辞曾是「预检通过 / 流式运行 / 核验中」，与列表页的「草稿 / 持续同步 /
 * 运行中」并存。同一批任务在两处叫不同名字，用户会以为是不同状态。
 * 现在两处共用同一份映射，只剩一种说法。
 */
function statusText(status: string) {
  return statusView(status).label;
}

function tone(status: string) {
  return statusView(status).tone;
}

function modeText(mode: string) {
  const map: Record<string, string> = {
    FULL: "全量",
    CONDITION_INCREMENTAL: "条件增量",
    CDC: "实时 CDC",
  };
  return map[mode] ?? mode;
}

export function MigrationTaskList({
  sources,
  onEdit,
  onNew,
  refreshToken,
}: {
  sources: Datasource[];
  onEdit: (task: TaskDetail) => void;
  onNew: () => void;
  refreshToken?: number;
}) {
  const [items, setItems] = useState<TaskDetail[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(10);
  const [keyword, setKeyword] = useState("");
  const [search, setSearch] = useState("");
  const [searchNonce, setSearchNonce] = useState(0);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selected, setSelected] = useState<TaskDetail | null>(null);
  /**
   * 多选集合（批量删除用）。只存 taskId：任务行随刷新整体替换，存整行会让勾选指向旧对象。
   * 跨页保留，用户可以分页累积勾选后一次删除。
   */
  const [checked, setChecked] = useState<string[]>([]);
  /** 单条删除的待确认 taskId；非空时该行按钮换成「确认删除/取消」。 */
  const [confirmingId, setConfirmingId] = useState("");
  /** 批量删除的二次确认开关。 */
  const [batchConfirm, setBatchConfirm] = useState(false);
  /** 批量删除进行中的进度，用于「删除中 3/12」。 */
  const [batchBusy, setBatchBusy] = useState<{ done: number; total: number } | null>(null);
  const [executions, setExecutions] = useState<ExecutionSummary[]>([]);
  const [executionDetail, setExecutionDetail] = useState<Record<string, unknown> | null>(
    null,
  );
  const [report, setReport] = useState<Record<string, unknown> | null>(null);
  /** 报告多维筛选：回执状态 × 目标操作 × 表名关键字，作用域是单次执行的目标操作回执。 */
  const [reportStatus, setReportStatus] = useState("");
  const [reportAction, setReportAction] = useState("");
  const [reportKeyword, setReportKeyword] = useState("");

  const pages = Math.max(1, Math.ceil(total / pageSize));

  const reportRows = ((report?.targetActions as Record<string, unknown>[]) ?? []).filter(
    (row) => {
      if (reportStatus && String(row.status ?? "") !== reportStatus) return false;
      if (reportAction && String(row.target_action ?? "") !== reportAction) return false;
      const keyword = reportKeyword.trim().toLowerCase();
      if (keyword) {
        const text = `${row.source_table ?? ""} ${row.target_table ?? ""}`.toLowerCase();
        if (!text.includes(keyword)) return false;
      }
      return true;
    },
  );

  function openReportView(taskId: string, executionId: string) {
    setReportStatus("");
    setReportAction("");
    setReportKeyword("");
    void getExecutionReport(taskId, executionId)
      .then(setReport)
      .catch((failure) => setError((failure as Error).message));
  }

  async function refresh() {
    setBusy(true);
    setError("");
    try {
      const result = await listTasks({ page, pageSize, keyword: search, status });
      setItems(result.items ?? []);
      setTotal(result.total ?? 0);
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, [page, pageSize, search, status, refreshToken, searchNonce]);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await fn();
      await refresh();
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function openDetail(task: TaskDetail) {
    setSelected(task);
    setExecutionDetail(null);
    setReport(null);
    setExecutions([]);
    try {
      setExecutions(await listExecutions(task.taskId));
    } catch (failure) {
      setError((failure as Error).message);
    }
  }

  /**
   * 删除单个同步任务。
   *
   * <p>后端对「有执行历史」的任务返回 TASK_HAS_EXECUTIONS 而不是删除——审计记录不能抹掉。
   * 这里不预先按执行次数在前端隐藏按钮：执行次数来自列表快照，可能已经过期，
   * 让后端做唯一裁决、把它的原因如实显示出来，比前端猜测更可靠。
   */
  async function removeOne(taskId: string) {
    await run(async () => {
      try {
        await deleteTask(taskId);
        setNotice("迁移任务已删除");
      } finally {
        setConfirmingId("");
        setChecked((prev) => prev.filter((id) => id !== taskId));
        if (selected?.taskId === taskId) setSelected(null);
      }
    });
  }

  /**
   * 批量删除勾选的同步任务。
   *
   * <p>后端只有单条 DELETE，串行调用：删除会写 sync_task_config 并追加事件记录，
   * 并发删除同一批容易出现锁竞争与事件顺序错乱，确定性比速度重要。
   * 逐条收集失败原因并区分「有执行历史」这一类，让用户知道哪些是必然删不掉的，
   * 而不是笼统报一句失败后反复重试。
   */
  async function removeSelected() {
    const ids = [...checked];
    if (!ids.length) return;
    setBatchBusy({ done: 0, total: ids.length });
    setError("");
    setNotice("");
    const failed: string[] = [];
    let hasExecutions = 0;
    let done = 0;
    for (const id of ids) {
      try {
        await deleteTask(id);
        if (selected?.taskId === id) setSelected(null);
      } catch (failure) {
        failed.push(id);
        // 优先用错误码判断，文本匹配只作兜底：后端文案会随版本调整，
        // 但 TASK_HAS_EXECUTIONS 是契约里稳定的标识。
        const code = (failure as { code?: string }).code ?? "";
        const message = (failure as Error).message ?? "";
        if (code === "TASK_HAS_EXECUTIONS" || message.includes("执行历史")) hasExecutions += 1;
      }
      done += 1;
      setBatchBusy({ done, total: ids.length });
    }
    setBatchBusy(null);
    setBatchConfirm(false);
    setChecked(failed);
    await refresh();
    setNotice(
      failed.length
        ? `已删除 ${ids.length - failed.length} 个，${failed.length} 个未删除` +
            (hasExecutions ? `（其中 ${hasExecutions} 个已有执行历史，不可删除）` : "")
        : `已删除 ${ids.length} 个迁移任务`,
    );
  }

  async function refreshSelectedExecutions(task: TaskDetail) {
    setExecutions(await listExecutions(task.taskId));
    await refresh();
  }

  const nameOf = (id: string) =>
    sources.find((item) => item.id === id)?.name ?? id;
  const shortId = (id: string) => (id.length > 12 ? `${id.slice(0, 8)}…` : id);
  // 列表只展示异构方向的数据库类型（MySQL → PostgreSQL），完整数据源名放进 hover。
  const typeOf = (id: string) => {
    const type = sources.find((item) => item.id === id)?.type ?? "";
    return databaseNames[type.toUpperCase()] ?? (type || shortId(id));
  };
  const selectedDeletable = Boolean(
    selected &&
      !selected.legacy &&
      selected.executionCount === 0 &&
      !selected.activeExecutionId,
  );

  return (
    <div className="card task-list">
      <div className="card-b">
        <div className="grid3 filter-grid" style={{ marginBottom: 10 }}>
          <div className="field search-field">
            <div className="search-line">
              <input
                id="mtSearch"
                aria-label="搜索"
                value={keyword}
                placeholder="任务名 / ID / 模式"
                onChange={(event) => setKeyword(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    setPage(0);
                    setSearch(keyword);
                    setSearchNonce((current) => current + 1);
                  }
                }}
              />
              <button
                className="btn sm"
                onClick={() => {
                  setPage(0);
                  setSearch(keyword);
                  setSearchNonce((current) => current + 1);
                }}
              >
                查询
              </button>
            </div>
          </div>
          <div className="field status-field">
            <select
              id="mtStatus"
              aria-label="配置状态"
              value={status}
              onChange={(event) => {
                setPage(0);
                setStatus(event.target.value);
              }}
            >
              {STATUS_OPTIONS.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </div>
        </div>

        {error && (
          <div className="notice" style={{ color: "var(--sy-danger)" }}>
            <div>{error}</div>
          </div>
        )}
        {notice && (
          <div className="notice">
            <div>{notice}</div>
          </div>
        )}

        <div className="tblwrap" style={{ maxHeight: "none" }}>
          <table className="tbl">
            <thead>
              <tr>
                <th style={{ width: 34 }}>
                  {/* 全选只作用于当前页；跨页勾选靠逐行累积。 */}
                  <input
                    type="checkbox"
                    aria-label="全选当前页迁移任务"
                    checked={items.length > 0 && items.every((t) => checked.includes(t.taskId))}
                    ref={(el) => {
                      if (el)
                        el.indeterminate =
                          items.some((t) => checked.includes(t.taskId)) &&
                          !items.every((t) => checked.includes(t.taskId));
                    }}
                    onChange={(event) => {
                      const ids = items.map((t) => t.taskId);
                      setChecked(
                        event.target.checked
                          ? [...new Set([...checked, ...ids])]
                          : checked.filter((id) => !ids.includes(id)),
                      );
                    }}
                  />
                </th>
                <th>任务</th>
                <th style={{ width: "9%" }}>模式</th>
                <th style={{ width: "20%" }}>源 → 目标</th>
                <th style={{ width: "14%" }}>配置状态</th>
                <th style={{ width: "13%" }}>最近执行</th>
                <th style={{ width: "18%" }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {items.length === 0 && (
                <tr>
                  <td colSpan={7}>
                    {busy ? (
                      <div className="empty">
                        <div className="empty-t">加载中…</div>
                      </div>
                    ) : (
                      <div className="empty">
                        <div className="empty-t">暂无迁移任务</div>
                        <div className="empty-s">先创建任务并预检，通过后再执行</div>
                        <button className="btn primary sm" onClick={onNew}>
                          创建任务
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              )}
              {items.map((task) => {
                return (
                  <tr key={task.taskId} data-task-id={task.taskId}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`选择迁移任务 ${task.name}`}
                        checked={checked.includes(task.taskId)}
                        onChange={(event) =>
                          setChecked(
                            event.target.checked
                              ? [...new Set([...checked, task.taskId])]
                              : checked.filter((id) => id !== task.taskId),
                          )
                        }
                      />
                    </td>
                    <td>
                      <div className="task-name" title={task.name}>
                        {task.name}
                      </div>
                      <div className="mono task-id" title={task.taskId}>
                        {task.config?.tables?.length ?? 0} 表 · {task.taskId}
                      </div>
                    </td>
                    <td>{modeText(task.mode)}</td>
                    <td>
                      <span
                        className="task-endpoints"
                        title={`${nameOf(task.sourceDatasourceId)} → ${nameOf(
                          task.targetDatasourceId,
                        )}`}
                      >
                        <span className="ep-name">
                          {typeOf(task.sourceDatasourceId)}
                        </span>
                        <span className="ep-arrow">→</span>
                        <span className="ep-name">
                          {typeOf(task.targetDatasourceId)}
                        </span>
                      </span>
                    </td>
                    <td>
                      <span className={`chip ${tone(task.configStatus)}`}>
                        {statusText(task.configStatus)}
                      </span>
                    </td>
                    <td>
                      {task.latestExecution ? (
                        <span className={`chip ${tone(task.latestExecution.status)}`}>
                          {statusText(task.latestExecution.status)}
                        </span>
                      ) : (
                        <span className="chip ghost">未执行</span>
                      )}
                    </td>
                    <td>
                      <div className="task-actions">
                        <button
                          className="btn sm"
                          onClick={() =>
                            task.legacy ? void openDetail(task) : onEdit(task)
                          }
                        >
                          {task.legacy ? "查看" : "编辑"}
                        </button>
                        <button className="btn sm" onClick={() => void openDetail(task)}>
                          详情
                        </button>
                        {confirmingId === task.taskId ? (
                          <>
                            <button
                              className="btn sm danger"
                              disabled={busy}
                              onClick={() => void removeOne(task.taskId)}
                            >
                              确认删除
                            </button>
                            <button
                              className="btn sm"
                              disabled={busy}
                              onClick={() => setConfirmingId("")}
                            >
                              取消
                            </button>
                          </>
                        ) : (
                          <button
                            className="btn sm danger-text"
                            disabled={busy}
                            title="仅未执行过的任务可删除；已执行的是审计证据"
                            onClick={() => setConfirmingId(task.taskId)}
                          >
                            删除
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {checked.length > 0 && (
          <div className="sy-batch-bar" role="region" aria-label="同步任务批量操作">
            {batchConfirm ? (
              <>
                <span className="sy-batch-count">
                  确认删除选中的 <strong>{checked.length}</strong> 个迁移任务？仅未执行过的可以删除。
                </span>
                <div className="grow" />
                <button
                  className="btn sm danger"
                  disabled={busy || batchBusy != null}
                  onClick={() => void removeSelected()}
                >
                  {batchBusy ? `删除中 ${batchBusy.done}/${batchBusy.total}` : "确认批量删除"}
                </button>
                <button
                  className="btn sm"
                  disabled={batchBusy != null}
                  onClick={() => setBatchConfirm(false)}
                >
                  取消
                </button>
              </>
            ) : (
              <>
                <span className="sy-batch-count">
                  已选 <strong>{checked.length}</strong> 个迁移任务
                </span>
                <div className="grow" />
                <button className="btn sm" onClick={() => setChecked([])}>
                  取消选择
                </button>
                <button
                  className="btn sm danger-text"
                  onClick={() => setBatchConfirm(true)}
                >
                  批量删除
                </button>
              </>
            )}
          </div>
        )}

        <div className="pager">
          <span className="hint">
            第 {page + 1} / {pages} 页 · 共 {total} 条
          </span>
          <div className="pager-right">
            <label className="pager-size" htmlFor="mtPageSize">
              <span>每页</span>
              <select
                id="mtPageSize"
                aria-label="每页条数"
                value={pageSize}
                onChange={(event) => {
                  setPage(0);
                  setPageSize(Number(event.target.value));
                }}
              >
                {PAGE_SIZES.map((size) => (
                  <option key={size} value={size}>
                    {size}
                  </option>
                ))}
              </select>
              <span>条</span>
            </label>
            <div className="pager-nav">
              <button
                className="btn sm sy-pager-btn"
                disabled={busy || page <= 0}
                onClick={() => setPage((current) => Math.max(0, current - 1))}
              >
                上一页
              </button>
              <button
                className="btn sm sy-pager-btn"
                disabled={busy || page + 1 >= pages}
                onClick={() => setPage((current) => current + 1)}
              >
                下一页
              </button>
            </div>
          </div>
        </div>

        {selected && (
          <div className="sect detail-panel" style={{ marginTop: 18 }}>
            <div className="sect-h">
              <span>任务详情 · {selected.name}</span>
              <div className="detail-actions">
                {!selected.legacy && (
                  <button
                    className="btn sm"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        const copy = await cloneTask(selected.taskId);
                        setNotice(`已复制为 ${copy.name}`);
                        onEdit(copy);
                      })
                    }
                  >
                    复制
                  </button>
                )}
                {selectedDeletable && (
                  <button
                    className="btn sm"
                    disabled={busy}
                    onClick={() => {
                      if (
                        !window.confirm(
                          `删除任务「${selected.name}」？已有执行历史的任务只会保留审计，不能删除。`,
                        )
                      )
                        return;
                      void run(async () => {
                        await deleteTask(selected.taskId);
                        setSelected(null);
                        setNotice("任务已删除");
                      });
                    }}
                  >
                    删除
                  </button>
                )}
                <button className="btn sm" onClick={() => setSelected(null)}>
                  关闭
                </button>
              </div>
            </div>
            <div className="grid2">
              <div>
                <div className="hint">配置修订</div>
                <b>{selected.revision}</b>
              </div>
              <div>
                <div className="hint">可编辑</div>
                <b>{selected.editable ? "是" : "否"}</b>
              </div>
            </div>
            {selected.blockedActions.length > 0 && (
              <div style={{ marginTop: 10 }}>
                {selected.blockedActions.map((blocked) => (
                  <div key={blocked.action} className="notice" style={{ marginBottom: 4 }}>
                    <div style={{ fontSize: 12 }}>
                      <b>{blocked.code}</b> · {blocked.message}
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="sect" style={{ marginTop: 12 }}>
              <div className="sect-h">
                <span>执行记录</span>
                <span className="sect-n">{executions.length} 条</span>
              </div>
              <div className="tblwrap" style={{ maxHeight: 220 }}>
                <table className="tbl">
                  <thead>
                    <tr>
                      <th>执行 ID</th>
                      <th>序次</th>
                      <th>状态</th>
                      <th>结果</th>
                      <th>开始</th>
                      <th style={{ width: 230 }}>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {executions.length === 0 && (
                      <tr>
                        <td colSpan={6} style={{ textAlign: "center", padding: 16 }}>
                          尚未执行
                        </td>
                      </tr>
                    )}
                    {executions.map((execution) => {
                      const active = ![
                        "SUCCEEDED",
                        "FAILED",
                        "CANCELLED",
                        "UNKNOWN_OUTCOME",
                      ].includes(execution.status);
                      return (
                        <tr key={execution.executionId}>
                          <td className="mono" style={{ fontSize: 11 }}>
                            {execution.executionId.slice(0, 20)}…
                          </td>
                          <td>{execution.executionOrdinal}</td>
                          <td>
                            <span className={`chip ${tone(execution.status)}`}>
                              {statusText(execution.status)}
                            </span>
                          </td>
                          <td style={{ fontSize: 11.5 }}>
                            {execution.resultMessage ?? execution.resultCode ?? "—"}
                          </td>
                          <td style={{ fontSize: 11.5 }}>{execution.startedAt ?? "—"}</td>
                          <td>
                            <div style={{ display: "flex", gap: 4 }}>
                              <button
                                className="btn sm"
                                onClick={() =>
                                  void getExecution(selected.taskId, execution.executionId)
                                    .then(setExecutionDetail)
                                    .catch((failure) =>
                                      setError((failure as Error).message),
                                    )
                                }
                              >
                                明细
                              </button>
                              <button
                                className="btn sm"
                                onClick={() => openReportView(selected.taskId, execution.executionId)}
                              >
                                报告
                              </button>
                              {active && (
                                <button
                                  className="btn sm"
                                  disabled={busy}
                                  onClick={() => {
                                    if (
                                      !window.confirm(
                                        "取消该执行？已写入目标的数据不会自动回滚。",
                                      )
                                    )
                                      return;
                                    void run(async () => {
                                      const result = await cancelExecution(
                                        selected.taskId,
                                        execution.executionId,
                                      );
                                      setNotice(
                                        `执行 ${result.executionId.slice(0, 16)}… 已取消`,
                                      );
                                      await refreshSelectedExecutions(selected);
                                    });
                                  }}
                                >
                                  取消
                                </button>
                              )}
                              {execution.status === "FAILED" && (
                                <button
                                  className="btn sm"
                                  disabled={busy}
                                  onClick={() => {
                                    if (
                                      !window.confirm(
                                        "只重跑失败表？该操作会创建新的执行记录，不会清理成功表。",
                                      )
                                    )
                                      return;
                                    void run(async () => {
                                      const result = await retryFailedTables(
                                        selected.taskId,
                                        execution.executionId,
                                      );
                                      setNotice(
                                        `失败表重跑已入队：${result.executionId}（${result.status}）`,
                                      );
                                      await refreshSelectedExecutions(selected);
                                    });
                                  }}
                                >
                                  重跑失败表
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {executionDetail && (
              <div className="sect" style={{ marginTop: 12 }}>
                <div className="sect-h">
                  <span>本次执行明细</span>
                  <span className="sect-n">
                    {String(executionDetail.executionId ?? "")}
                  </span>
                </div>
                <div className="tblwrap" style={{ maxHeight: 260 }}>
                  <table className="tbl">
                    <thead>
                      <tr>
                        <th>表</th>
                        <th>状态</th>
                        <th>读取行</th>
                        <th>目标提交</th>
                        <th>错误</th>
                      </tr>
                    </thead>
                    <tbody>
                      {((executionDetail.tableResults as Record<string, unknown>[]) ?? [])
                        .length === 0 && (
                        <tr>
                          <td colSpan={5} style={{ textAlign: "center", padding: 16 }}>
                            没有表级回执
                          </td>
                        </tr>
                      )}
                      {((executionDetail.tableResults as Record<string, unknown>[]) ?? []).map(
                        (row, index) => (
                          <tr key={`${row.table_id}-${index}`}>
                            <td className="mono" style={{ fontSize: 11 }}>
                              {String(row.target_name ?? row.source_name ?? "—")}
                            </td>
                            <td>{String(row.status ?? "—")}</td>
                            <td>{String(row.read_rows ?? "—")}</td>
                            <td>{String(row.commit_ack_rows ?? "—")}</td>
                            <td style={{ fontSize: 11 }}>
                              {String(row.error_code ?? "—")}
                            </td>
                          </tr>
                        ),
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {report && (
              <div className="sect" style={{ marginTop: 12 }}>
                <div className="sect-h">
                  <span>执行报告</span>
                  <span className="sect-n">
                    {String(report.verificationStatus ?? "PENDING")}
                  </span>
                </div>
                <div className="grid3">
                  <div>
                    <div className="hint">源行数</div>
                    <b>{String(report.sourceRows ?? 0)}</b>
                  </div>
                  <div>
                    <div className="hint">目标提交</div>
                    <b>{String(report.targetRows ?? 0)}</b>
                  </div>
                  <div>
                    <div className="hint">失败 / 跳过</div>
                    <b>
                      {String(report.failedTables ?? 0)} /{" "}
                      {String(report.skippedTables ?? 0)}
                    </b>
                  </div>
                </div>

                {/* 多维筛选：状态 × 目标操作 × 表名关键字，作用域为本次执行的回执。 */}
                <div className="report-filters">
                  <select
                    aria-label="报告状态筛选"
                    value={reportStatus}
                    onChange={(event) => setReportStatus(event.target.value)}
                  >
                    <option value="">全部状态</option>
                    {Object.entries(RECEIPT_STATUS).map(([value, meta]) => (
                      <option key={value} value={value}>
                        {meta.label}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="报告目标操作筛选"
                    value={reportAction}
                    onChange={(event) => setReportAction(event.target.value)}
                  >
                    {REPORT_ACTION_OPTIONS.map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                  <input
                    aria-label="报告表名搜索"
                    placeholder="按源表 / 目标表名过滤"
                    value={reportKeyword}
                    onChange={(event) => setReportKeyword(event.target.value)}
                  />
                  <span className="small-muted">
                    {reportRows.length} /{" "}
                    {((report.targetActions as Record<string, unknown>[]) ?? []).length} 条
                  </span>
                </div>

                <div className="tblwrap" style={{ maxHeight: 240, marginTop: 10 }}>
                  <table className="tbl">
                    <thead>
                      <tr>
                        <th>源表</th>
                        <th>目标表</th>
                        <th>操作</th>
                        <th>状态</th>
                        <th>备份</th>
                        <th>时间</th>
                      </tr>
                    </thead>
                    <tbody>
                      {((report.targetActions as Record<string, unknown>[]) ?? []).length ===
                        0 && (
                        <tr>
                          <td colSpan={6} style={{ textAlign: "center", padding: 16 }}>
                            没有目标操作回执
                          </td>
                        </tr>
                      )}
                      {((report.targetActions as Record<string, unknown>[]) ?? []).length >
                        0 &&
                        reportRows.length === 0 && (
                          <tr>
                            <td colSpan={6} style={{ textAlign: "center", padding: 16 }}>
                              没有匹配的对象
                            </td>
                          </tr>
                        )}
                      {reportRows.map((row, index) => {
                        const status = receiptStatus(String(row.status ?? ""));
                        return (
                          <tr key={`${row.source_table}-${index}`}>
                            <td className="mono" style={{ fontSize: 11 }}>
                              {String(row.source_table ?? "—")}
                            </td>
                            <td className="mono" style={{ fontSize: 11 }}>
                              {String(row.target_table ?? "—")}
                            </td>
                            <td>{String(row.target_action ?? "—")}</td>
                            <td>
                              <span className={`chip ${status.tone}`}>{status.label}</span>
                            </td>
                            <td className="mono" style={{ fontSize: 10.5 }}>
                              {String(row.backup_reference ?? "—")}
                            </td>
                            <td style={{ fontSize: 11 }}>{String(row.created_at ?? "—")}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <ul className="hint" style={{ marginTop: 8, paddingLeft: 18 }}>
                  {((report.notes as string[]) ?? []).map((note) => (
                    <li key={note}>{note}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
