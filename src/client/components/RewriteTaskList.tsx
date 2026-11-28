import React, { Fragment, useCallback, useEffect, useState } from "react";
import { request, requestKey } from "../api.ts";
import { useStreamEvent, useStreamState } from "../eventStream.ts";
import { objectTypeLabel, sortObjectTypes } from "../objectTypes.ts";
import { exportRevisions } from "./RewriteExport.ts";
import { SqlCodeBlock } from "./SqlCodeBlock.tsx";
import { SqlEditor } from "./SqlEditor.tsx";
import { StructureMigrationList } from "./StructureMigrationList.tsx";
import type { WorkspaceState } from "../useWorkspace.tsx";

/** One row of GET /rewrite/tasks/database: a task plus the counts needed to judge it. */
interface TaskRow {
  id: string;
  displayName: string;
  sourceId: string | null;
  sourceDialect: string | null;
  targetDialect: string;
  status: string;
  createdAt: string;
  finishedAt: string | null;
  executedAt: string | null;
  itemTotal: number;
  /** Objects finished so far; equals itemTotal once the run ends. */
  itemDone: number;
  itemOk: number;
  itemReview: number;
  itemFailed: number;
  startedAt?: string | null;
  /** Worker count chosen at creation; drives the concurrency of each dependency phase. */
  threads?: number | null;
  /** Object currently being rewritten, only meaningful while the task is RUNNING. */
  currentObject?: string | null;
  objectCount: number;
  schema: string | null;
  sourceVersion?: string;
  targetVersion?: string;
  targetSchema?: string;
}

/** 导出/生成迁移任务用的最小行：跨页勾选后仍握有 revision 与摘要，不必回查当前页。 */
interface PickedItem {
  key: string;
  revisionId: string;
  sha256: string;
}

interface TaskItemRow {
  inputKey: string;
  objectType?: string | null;
  /** 源 DDL 的摘要：用于说明这份候选是基于哪一份采集结果生成的。 */
  sourceHash?: string | null;
  revisionId: string | null;
  /** 候选 SQL 的摘要，导出时用于校验内容未被替换。 */
  sha256?: string | null;
  /** 候选版本的创建时间；人工修改不产生新版本，时间仍是首次生成时间。 */
  revisionCreatedAt?: string | null;
  /** 引擎原始判定，用于区分「部分改写」与「需人工审查」。 */
  engineStatus?: string | null;
  /** 采集到的源 DDL，与 targetSql 组成双栏对比。 */
  sourceSql?: string | null;
  /** 候选/人工修改后的目标 SQL。 */
  targetSql?: string | null;
  status: string;
  errorCode: string | null;
  errorMessage: string | null;
}

const DIALECTS: Record<string, string> = {
  MYSQL: "MySQL",
  ORACLE: "Oracle",
  SQLSERVER: "SQL Server",
  POSTGRESQL: "PostgreSQL",
  HGDB: "HGDB",
};
const DEFAULT_VERSION: Record<string, string> = {
  MYSQL: "8.4",
  ORACLE: "19",
  SQLSERVER: "16",
  POSTGRESQL: "16",
};

/**
 * Concrete progress for one run.
 *
 * <p>A bare percentage hides whether the run is advancing or stuck, so the caller shows the counts
 * alongside it. Total comes from the task, not from the rows, because a row is only created once it
 * finishes — measuring against rows would make progress look complete while work is pending.
 */
function progressOf(task: TaskRow) {
  const total = Math.max(task.itemTotal || 0, task.objectCount || 0);
  const done = Math.min(task.itemDone || 0, total);
  const ok = Math.min(task.itemOk || 0, total);
  const review = Math.min(task.itemReview || 0, total);
  const failed = Math.min(task.itemFailed || 0, total);
  // 0/0 is not 100%: a task that failed before collecting anything has no progress to claim.
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  return {
    total,
    done,
    ok,
    review,
    failed,
    pct,
    okPct: total > 0 ? (ok / total) * 100 : 0,
    reviewPct: total > 0 ? (review / total) * 100 : 0,
    failedPct: total > 0 ? (failed / total) * 100 : 0,
  };
}

/**
 * One honest sentence for the second progress line; "已完成" must never hide failures.
 *
 * <p>这里承担了原本属于「状态」列的全部信息：三态计数、以及没有任何对象产出行时的
 * 终态（执行失败 / 已取消）。列表只留一列说进度，状态列删掉后不会丢语义。
 */
function progressNote(task: TaskRow) {
  const total = Math.max(task.itemTotal || 0, task.objectCount || 0);
  // 三态计数同时展示：只显示其中一种会让"33 个失败"和橙色审查段在视觉上互相矛盾，
  // 用户无法从一行文字里同时读到成功 / 待审 / 失败的真实分布。
  const parts: string[] = [];
  if (task.itemOk > 0) parts.push(`${task.itemOk} 成功`);
  if (task.itemReview > 0) parts.push(`${task.itemReview} 待审`);
  if (task.itemFailed > 0) parts.push(`${task.itemFailed} 失败`);
  if (parts.length === 0) {
    if (task.status === "RUNNING") return "执行中";
    // 一个对象都没产出（例如源连接在建连阶段就断了）：只有终态能解释这行进度。
    if (task.status === "FAILED") return "执行失败";
    if (task.status === "CANCELLED") return "已取消";
    return total > 0 && task.itemDone >= total ? "全部成功" : "已执行";
  }
  return parts.join(" · ");
}

/**
 * 三态计数逐项着色：成功绿、待审橙、失败红。
 *
 * <p>整行只套一个色类（旧做法）会让「5 成功 · 10 待审 · 1 失败」全部被染成红色，
 * 用户读到的颜色和数字对不上。这里按语义拆成独立片段，颜色与数字一一对应。
 */
function progressSegments(task: TaskRow): { text: string; tone: string }[] | null {
  const segs: { text: string; tone: string }[] = [];
  if (task.itemOk > 0) segs.push({ text: `${task.itemOk} 成功`, tone: "is-ok" });
  if (task.itemReview > 0) segs.push({ text: `${task.itemReview} 待审`, tone: "is-warn" });
  if (task.itemFailed > 0) segs.push({ text: `${task.itemFailed} 失败`, tone: "is-risk" });
  return segs.length > 0 ? segs : null;
}

/** 进度行第二句的语义色：失败压在其它结论之上，取消是中性终态。 */
function progressNoteTone(task: TaskRow) {
  if (task.itemFailed > 0 || task.status === "FAILED") return "is-risk";
  if (task.itemReview > 0) return "is-warn";
  if (task.status === "CANCELLED") return "is-muted";
  if (task.status === "RUNNING") return "is-running";
  return "is-ok";
}

/**
 * 四态：完全改写 / 部分改写 / 需人工审查 / 失败。
 *
 * <p>只看 status 分不出后两者——数据库里 REVIEW 同时承载"部分改写"和"需人工审查"，
 * 所以有 engine_status 时优先按它细化，缺失时退回 status。
 */
function rewriteState(item: TaskItemRow): "FULL" | "PARTIAL" | "MANUAL" | "FAILED" | "PENDING" {
  const engine = (item.engineStatus ?? "").toUpperCase();
  const status = (item.status ?? "").toUpperCase();
  if (status === "PENDING" || status === "RUNNING") return "PENDING";
  if (status === "FAILED" || engine === "UNSUPPORTED" || engine === "BLOCKED") return "FAILED";
  if (engine === "PARTIAL_REWRITE") return "PARTIAL";
  if (status === "PARTIAL") return "PARTIAL";
  if (status === "OK") return "FULL";
  if (engine === "MANUAL_EDIT") return "MANUAL";
  return "MANUAL";
}

function itemLabel(item: TaskItemRow) {
  return {
    FULL: "完全改写",
    PARTIAL: "部分改写",
    MANUAL: "需人工审查",
    FAILED: "失败",
    PENDING: "待执行",
  }[rewriteState(item)];
}

function itemChipClass(item: TaskItemRow) {
  return {
    FULL: "chip",
    PARTIAL: "chip warn",
    MANUAL: "chip blue",
    FAILED: "chip risk",
    PENDING: "chip neutral",
  }[rewriteState(item)];
}

function formatTime(value?: string | null) {
  if (!value) return "—";
  // SQLite stores ISO-8601; showing the date and minute is enough for a task list.
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(
    parsed.getHours(),
  )}:${pad(parsed.getMinutes())}`;
}

const TASK_PAGE_SIZE = 10;

/**
 * Fetches one task page from the server.
 *
 * <p>The legacy endpoint returns a bare array; the paginated contract returns an envelope. Both are
 * normalised here so the pager can use a real total instead of guessing from the current row count.
 */
async function fetchTaskPage(
  page: number,
  status: string,
  keyword: string,
  size = TASK_PAGE_SIZE,
) {
  const params = new URLSearchParams({
    page: String(page),
    pageSize: String(size),
  });
  if (status) params.set("status", status);
  if (keyword.trim()) params.set("keyword", keyword.trim());
  const result = await request<
    { items?: TaskRow[]; total?: number } | TaskRow[]
  >(`/rewrite/tasks/database?${params.toString()}`);
  if (Array.isArray(result)) return { items: result, total: result.length };
  const items = result.items ?? [];
  return { items, total: result.total ?? items.length };
}

export function RewriteTaskList({
  state,
  refreshToken = 0,
}: {
  state: WorkspaceState;
  /** 创建任务后递增，任务列表回到第一页并重新读取，避免“已创建但列表里看不到”。 */
  refreshToken?: number;
}) {
  const { act, busy, setNotice } = state;
  const [rows, setRows] = useState<TaskRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(TASK_PAGE_SIZE);
  const [filter, setFilter] = useState("");
  /** 服务端按任务名 / ID 检索；只在回车、清空或切筛选时提交。 */
  const [keyword, setKeyword] = useState("");
  const [editing, setEditing] = useState<TaskRow | null>(null);
  // Rewritten SQL never carries a schema; the target namespace is chosen when the structure
  // migration task is created, not when the rewrite task is edited.
  const [draft, setDraft] = useState({
    name: "",
    targetDialect: "",
    targetVersion: "",
  });
  const [confirming, setConfirming] = useState<string>("");
  /**
   * 任务列表的多选集合（批量删除用）。
   *
   * <p>跨页保留：翻页后仍记得上一页勾过的任务，底部批量条显示的是「已选 N 个」的累计值。
   * 只存 id 不存整行——删除与刷新会整体替换 rows，存行会让勾选态指向已不存在的对象。
   */
  const [selectedTasks, setSelectedTasks] = useState<string[]>([]);
  /** 批量删除的二次确认：为真时底部确认条替换掉常规批量条。 */
  const [batchConfirm, setBatchConfirm] = useState(false);
  /** 批量删除进行中的进度，用于「正在删除 3/12」这类反馈。 */
  const [batchBusy, setBatchBusy] = useState<{ done: number; total: number } | null>(null);
  /** 报告里勾选的可导出条目；revision 与摘要随勾选一起保存，跨页仍可导出。 */
  const [pickedItems, setPickedItems] = useState<PickedItem[]>([]);
  /** 报告弹窗只保存任务行；对象明细、计数与分页由服务端按当前筛选返回。 */
  const [viewing, setViewing] = useState<{ task: TaskRow } | null>(null);
  const [reportItems, setReportItems] = useState<TaskItemRow[]>([]);
  const [reportTotal, setReportTotal] = useState(0);
  const [reportTypeCounts, setReportTypeCounts] = useState<Record<string, number>>({});
  const [reportStateCounts, setReportStateCounts] = useState<Record<string, number>>({});
  const [reportSelectable, setReportSelectable] = useState<PickedItem[]>([]);
  /** 首次读取/筛选重读期间为真：否则一打开弹窗会先闪一行「该任务还没有结果」。 */
  const [reportLoading, setReportLoading] = useState(false);
  /** 保存候选或单对象重跑后递增，强制服务端重读当前页。 */
  const [reportReload, setReportReload] = useState(0);
  const [running, setRunning] = useState<string>("");
  /**
   * 对象详情弹窗指向的对象。
   *
   * <p>只存 key 而不存整行：保存候选与单对象重跑都会整体替换 items，存行会让弹窗停在旧内容上。
   */
  const [detailKey, setDetailKey] = useState<{ kind: "rewrite"; key: string } | null>(null);
  /** 正在编辑候选的对象与编辑中的文本。 */
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [draftSql, setDraftSql] = useState("");
  /** 报告对象表分页：page 从 0 起，数据只来自服务端当前页。 */
  const [reportPage, setReportPage] = useState(0);
  const [reportPageSize, setReportPageSize] = useState(10);
  /**
   * 列表页签：「改写任务」与「结构迁移任务」。结构迁移任务来自改写报告的
   * 「生成结构迁移任务」，生成后可在迁移页签内直接执行。
   */
  const [listTab, setListTab] = useState<"rewrite" | "migrate">(
    state.focusRewriteView ?? "rewrite",
  );
  /** 新建迁移任务后递增，让结构迁移列表回第一页重读。 */
  const [migRefresh, setMigRefresh] = useState(0);
  /** 报告弹窗里的「生成结构迁移任务」表单：目标库 + 目标模式。 */
  const [migFormOpen, setMigFormOpen] = useState(false);
  const [migTarget, setMigTarget] = useState("");
  const [migSchema, setMigSchema] = useState("");
  /** 报告筛选：关键字、对象类型、四态，全部交给服务端处理。 */
  const [query, setQuery] = useState("");
  const [objectTypeFilter, setObjectTypeFilter] = useState("");
  const [stateFilter, setStateFilter] = useState<
    "all" | "FULL" | "PARTIAL" | "MANUAL" | "FAILED"
  >("all");

  const load = useCallback(
    async (next = page, overrideKeyword?: string, overrideSize = pageSize) => {
      const search = overrideKeyword ?? keyword;
      let data = await fetchTaskPage(next, filter, search, overrideSize);
      let effective = next;
      // Deleting the last row of the last page must land on the previous page, not an empty one.
      if (!data.items.length && next > 0 && data.total > 0) {
        const last = Math.max(0, Math.ceil(data.total / overrideSize) - 1);
        if (last !== next) {
          effective = last;
          data = await fetchTaskPage(last, filter, search, overrideSize);
        }
      }
      setRows(data.items);
      setTotal(data.total);
      setPage(effective);
    },
    [filter, page, keyword, pageSize],
  );

  useEffect(() => {
    if (refreshToken > 0) {
      // A create already reported success. Reload quietly so that notice is not cleared by act(),
      // and surface only a refresh failure instead of silently showing stale rows.
      void load(0).catch((e) =>
        setNotice(e instanceof Error ? e.message : "任务列表刷新失败"),
      );
      return;
    }
    void act(() => load(0));
    // Reload when the filter changes or a new task was created; paging uses the buttons.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter, refreshToken]);

  useEffect(() => {
    if (state.focusRewriteView === "migrate") setListTab("migrate");
  }, [state.focusRewriteView]);

  // 总览点任务：按 ID 服务端检索并直接打开报告，避免用户再手动定位。
  useEffect(() => {
    const focus = state.focusRewriteTask;
    if (!focus) return;
    setListTab("rewrite");
    state.setFocusRewriteTask(null);
    void (async () => {
      try {
        const data = await request<{ items?: TaskRow[] }>(
          `/rewrite/tasks/database?page=0&pageSize=10&keyword=${encodeURIComponent(focus)}`,
        );
        const task = (data.items ?? []).find((row) => row.id === focus);
        if (task) await openReport(task);
      } catch {
        // 跳转失败不打断改写页；用户仍可在列表中手动打开。
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.focusRewriteTask]);

  /**
   * Polls while anything is running.
   *
   * <p>The backend commits each object separately, so a poll really does observe the counter move.
   * Polling stops as soon as no row is RUNNING: an idle list must not keep hitting the server.
   * While the SSE stream is live the events drive reloads instead, and the poller only stands by
   * as the fallback for a dropped connection.
   */
  const streamLive = useStreamState();
  /**
   * 逐对象进度帧直接打到对应行，不再整页重读。
   *
   * <p>一帧一读会让列表在长任务里持续闪烁，并反复穿插正在进行的编辑/滚动；而帧里已经带齐了
   * 同一批字段（计数、当前对象），本地合并即可。只有终态帧才重读：耗时、错误分布、当前对象
   * 清空这些必须由服务端口径给出。
   */
  useStreamEvent("rewrite.task", (data) => {
    const event = data as {
      taskId?: string;
      status?: string;
      itemTotal?: number;
      itemDone?: number;
      itemOk?: number;
      itemReview?: number;
      itemFailed?: number;
      currentObject?: string | null;
    } | null;
    if (!event || !event.taskId) {
      void load(page);
      return;
    }
    if (event.status === "RUNNING") {
      setRows((prev) =>
        prev.map((row) =>
          row.id === event.taskId
            ? {
                ...row,
                status: "RUNNING",
                itemTotal: event.itemTotal ?? row.itemTotal,
                itemDone: event.itemDone ?? row.itemDone,
                itemOk: event.itemOk ?? row.itemOk,
                itemReview: event.itemReview ?? row.itemReview,
                itemFailed: event.itemFailed ?? row.itemFailed,
                currentObject: event.currentObject ?? row.currentObject,
              }
            : row,
        ),
      );
      return;
    }
    void load(page);
  });
  useEffect(() => {
    const running = rows.some((row) => row.status === "RUNNING");
    if (!running || streamLive) return;
    const timer = setTimeout(() => {
      void load(page);
    }, 1200);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, page, streamLive]);

  /**
   * Esc closes the topmost layer only.
   *
   * <p>The detail dialog sits above the report, so one Esc must not dismiss both: closing the
   * report underneath would drop the operator's search and scroll position unexpectedly.
   */
  useEffect(() => {
    if (!viewing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (detailKey) {
        setDetailKey(null);
        setEditingKey(null);
      } else {
        setViewing(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewing, detailKey]);

  function openEdit(task: TaskRow) {
    setEditing(task);
    setDraft({
      name: task.displayName,
      targetDialect: task.targetDialect,
      targetVersion: task.targetVersion ?? DEFAULT_VERSION[task.targetDialect] ?? "",
    });
  }

  async function saveEdit() {
    if (!editing) return;
    await act(async () => {
      // A task that already ran keeps its target: changing it would leave stored results
      // describing a direction the task no longer declares. Only the name is sent in that case.
      const body =
        editing.status === "PENDING"
          ? draft
          : { name: draft.name };
      await request(`/rewrite/tasks/${encodeURIComponent(editing.id)}`, "PATCH", body);
      setEditing(null);
      await load();
      setNotice("任务已更新");
    });
  }

  async function remove(task: TaskRow) {
    await act(async () => {
      await request(`/rewrite/tasks/${encodeURIComponent(task.id)}`, "DELETE");
      setConfirming("");
      await load();
      setNotice("任务已删除");
    });
  }

  /**
   * 批量删除选中的改写任务。
   *
   * <p>后端只有单条 DELETE，这里串行调用而不是并发：任务是「同一任务重复执行只保留最新结果」
   * 的语义，并发删除同一批会让请求互相踩到级联清理（rewrite_task_object / revision），
   * 串行的确定性比速度重要。逐条统计失败，成功的从勾选集合移除、失败的原样保留，
   * 用户能直接看到「12 个里 10 个删掉、2 个失败」而不是一句笼统的报错。
   */
  async function removeSelected() {
    const ids = [...selectedTasks];
    if (!ids.length) return;
    setBatchBusy({ done: 0, total: ids.length });
    const failed: string[] = [];
    let done = 0;
    for (const id of ids) {
      try {
        await request(`/rewrite/tasks/${encodeURIComponent(id)}`, "DELETE");
      } catch {
        failed.push(id);
      }
      done += 1;
      setBatchBusy({ done, total: ids.length });
    }
    setBatchBusy(null);
    setBatchConfirm(false);
    setSelectedTasks(failed);
    await load();
    setNotice(
      failed.length
        ? `已删除 ${ids.length - failed.length} 个，${failed.length} 个删除失败（已保留勾选）`
        : `已删除 ${ids.length} 个任务`,
    );
  }

  /**
   * Runs a task straight from the list.
   *
   * <p>Re-running is deliberately allowed: the backend replaces the previous results, so the row
   * never accumulates a second outcome. The label says which of the two it will do.
   */
  async function run(task: TaskRow) {
    setRunning(task.id);
    try {
      await act(async () => {
        await request(
          `/rewrite/tasks/${encodeURIComponent(task.id)}/execute`,
          "POST",
          undefined,
          requestKey(),
        );
        await load();
        setNotice(
          task.executedAt
            ? "已重新执行，旧结果已被最新结果替换"
            : "执行完成，可点「结果」查看明细",
        );
      });
    } finally {
      setRunning("");
    }
  }

  /**
   * Opens a task's rewrite report. 结构迁移有自己的任务线与报告
   * （见 StructureMigrationList），改写报告只回答「候选 SQL 产出了什么」。
   */
  function openReport(task: TaskRow) {
    // Reset the modal's own filters: carrying a previous search into another report would show an
    // empty list for reasons the operator cannot see.
    setQuery("");
    setObjectTypeFilter("");
    setStateFilter("all");
    // A detail dialog left open from the previous task points at an object this task may not have.
    setDetailKey(null);
    setEditingKey(null);
    setReportPage(0);
    setPickedItems([]);
    setReportItems([]);
    setReportLoading(true);
    setViewing({ task });
  }

  /**
   * 报告明细统一由服务端过滤与分页（18 节）；keyword 输入做 250ms 防抖，避免每敲一个字都要一次请求。
   * 统计条的四态计数与类型下拉来自整任务数据，不随表格筛选改变。
   */
  useEffect(() => {
    if (!viewing) return;
    let alive = true;
    const taskId = viewing.task.id;
    const search = new URLSearchParams({
      page: String(reportPage),
      pageSize: String(reportPageSize),
    });
    if (query.trim()) search.set("keyword", query.trim());
    if (objectTypeFilter) search.set("objectType", objectTypeFilter);
    if (stateFilter !== "all") search.set("state", stateFilter);
    const fetchPage = (pageNo: number) => {
      const params = new URLSearchParams(search);
      params.set("page", String(pageNo));
      return request<{
        items?: TaskItemRow[];
        total?: number;
        pageSize?: number;
        typeCounts?: Record<string, number>;
        stateCounts?: Record<string, number>;
        selectable?: PickedItem[];
      }>(`/rewrite/tasks/${encodeURIComponent(taskId)}/objects?${params.toString()}`);
    };
    const handle = window.setTimeout(() => {
      void (async () => {
        try {
          let data = await fetchPage(reportPage);
          const count = data.total ?? 0;
          let effective = reportPage;
          if (!(data.items ?? []).length && reportPage > 0 && count > 0) {
            effective = Math.max(0, Math.ceil(count / (data.pageSize ?? reportPageSize)) - 1);
            if (effective !== reportPage) data = await fetchPage(effective);
          }
          if (!alive) return;
          setReportItems(data.items ?? []);
          setReportTotal(count);
          setReportTypeCounts(data.typeCounts ?? {});
          setReportStateCounts(data.stateCounts ?? {});
          setReportSelectable(data.selectable ?? []);
          setReportPage(effective);
        } catch (failure) {
          if (alive)
            setNotice(
              `报告读取失败：${failure instanceof Error ? failure.message : String(failure)}`,
            );
        } finally {
          if (alive) setReportLoading(false);
        }
      })();
    }, query.trim() ? 250 : 0);
    return () => {
      alive = false;
      window.clearTimeout(handle);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewing?.task.id, query, objectTypeFilter, stateFilter, reportPage, reportPageSize, reportReload]);

  /** 进入编辑：把当前候选放进文本框，避免在详情里直接改坏已生成的 SQL。 */
  function beginEdit(item: TaskItemRow) {
    setEditingKey(item.inputKey);
    setDraftSql(item.targetSql ?? "");
  }

  /** 关掉报告时一并关掉叠在它上面的对象详情，否则下次打开会带着上一个对象。 */
  function closeViewing() {
    setViewing(null);
    setDetailKey(null);
    setEditingKey(null);
  }

  /** 保存人工修改。后端会把状态置为「需人工审查」——人工改过的 SQL 没经过引擎规则。 */
  async function saveObjectSql(objectKey: string) {
    if (!viewing) return;
    await act(async () => {
      await request(
        `/rewrite/tasks/${encodeURIComponent(viewing.task.id)}/objects/${encodeURIComponent(objectKey)}`,
        "PATCH",
        { sql: draftSql },
      );
      setEditingKey(null);
      setNotice("候选已保存，状态回到需人工审查");
      setReportReload((n) => n + 1);
    });
  }

  /** 单对象重跑：只处理这一个对象，已成功的对象不重复采集。 */
  async function rerun(objectKey: string) {
    if (!viewing) return;
    await act(async () => {
      await request(
        `/rewrite/tasks/${encodeURIComponent(viewing.task.id)}/objects/${encodeURIComponent(objectKey)}/rerun`,
        "POST",
        undefined,
        requestKey(),
      );
      setNotice(`已重新执行 ${objectKey}`);
      setReportReload((n) => n + 1);
    });
  }

  /** 报告表格只渲染服务端返回的当前页；total 是过滤后的真实条数。 */
  const reportPageCount = Math.max(1, Math.ceil(reportTotal / reportPageSize));
  const reportActivePage = Math.min(reportPage, reportPageCount - 1);
  const reportPageItems = reportItems;
  /** 全选只作用于产出候选（revision）的行；失败行没有内容可交付。 */
  // 可勾选 = 有候选 且 不是改写失败。
  // 失败对象同样会落 revision（存的是失败时的候选或空 SQL），只按 revisionId 判断会把它们
  // 一起勾进结构迁移任务，生成一批注定执行失败的步骤。服务端 selectable 已排除 FAILED，
  // 这里再拦一道：当前页数据可能来自更早的响应，前端不能只依赖某一侧。
  const isSelectable = (item: TaskItemRow) =>
    Boolean(item.revisionId) && item.status.toUpperCase() !== "FAILED";
  const selectableOnPage = reportItems.filter(isSelectable);
  const asPicked = (item: TaskItemRow): PickedItem => ({
    key: item.inputKey,
    revisionId: item.revisionId as string,
    sha256: item.sha256 ?? "",
  });
  const pickPage = () =>
    setPickedItems((current) => {
      const keys = new Set(current.map((item) => item.key));
      return [...current, ...selectableOnPage.filter((item) => !keys.has(item.inputKey)).map(asPicked)];
    });
  /** 全部改写对象来自服务端的过滤结果，跨页选中不需要把整批明细拉到浏览器。 */
  const pickAll = () => setPickedItems(reportSelectable);

  /** 报告里勾选的行；勾选时就保存了 revision 与摘要，跨页仍可导出。 */
  const exportableItems = pickedItems;

  async function exportSelection() {
    if (!exportableItems.length || !viewing) return;
    await act(async () => {
      await exportRevisions(
        `/rewrite/tasks/${encodeURIComponent(viewing.task.id)}/export`,
        "ZIP",
        Object.fromEntries(
          exportableItems.map((i) => [i.revisionId as string, i.sha256 ?? ""]),
        ),
      );
      setNotice(`已导出 ${exportableItems.length} 个候选`);
    });
  }

  /** 全量导出：不传哈希，由后端按任务顺序导出所有通过目标语法的候选 DDL。 */
  async function exportAll() {
    if (!viewing) return;
    await act(async () => {
      await exportRevisions(
        `/rewrite/tasks/${encodeURIComponent(viewing.task.id)}/export`,
        "ZIP",
        {},
      );
      setNotice("已全量导出通过目标语法的 DDL");
    });
  }

  /** 结构迁移目标库候选：数据源不再区分只读，全部可选。 */
  const migCandidates = state.sources ?? [];

  function openMigForm() {
    if (!exportableItems.length || !viewing) return;
    const preferred =
      migCandidates.find((ds) => ds.id === state.selected) ??
      migCandidates.find((ds) => ds.type === "POSTGRESQL" || ds.type === "HGDB") ??
      migCandidates[0];
    setMigTarget(preferred?.id ?? "");
    setMigSchema(viewing.task.schema ?? "");
    setMigFormOpen(true);
  }

  /** 目标库的 schema 候选：切换目标库时拉取，拉取失败退回手输。 */
  const [migSchemaOptions, setMigSchemaOptions] = useState<string[]>([]);
  const [migSchemaLoading, setMigSchemaLoading] = useState(false);
  useEffect(() => {
    if (!migFormOpen || !migTarget) {
      setMigSchemaOptions([]);
      return;
    }
    let alive = true;
    setMigSchemaLoading(true);
    import("../syncClient.ts")
      .then(({ listSchemas }) => listSchemas(migTarget))
      .then((schemas) => {
        if (alive) setMigSchemaOptions(schemas ?? []);
      })
      .catch(() => {
        if (alive) setMigSchemaOptions([]);
      })
      .finally(() => {
        if (alive) setMigSchemaLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [migFormOpen, migTarget]);

  /**
   * 改写 SQL 不带 schema，对象落到哪里完全由这个字段决定，因此四种结构发布目标都要填。
   * 字段语义随库型变化：PG/Oracle 是 Schema，MySQL/SQLServer 是 Database；提交字段统一叫
   * targetSchema，由后端 JDBC 层按库型拼到 currentSchema / databaseName / URL path / ALTER SESSION。
   */
  function migNamespace(type: string): { label: string; placeholder: string; hint: string } {
    switch (type) {
      case "POSTGRESQL":
      case "HGDB":
        return {
          label: "目标模式 (Schema)",
          placeholder: "如 public",
          hint: "模式必须已存在；执行时写入 JDBC currentSchema 参数",
        };
      case "MYSQL":
        return {
          label: "目标数据库 (Database)",
          placeholder: "如 app_db",
          hint: "MySQL 的模式即数据库；执行时写入 JDBC URL 的 database 路径",
        };
      case "SQLSERVER":
        return {
          label: "目标数据库 (Database)",
          placeholder: "如 app_db",
          hint: "SQL Server 无 schema 连接属性；执行时写入 JDBC databaseName",
        };
      case "ORACLE":
        return {
          label: "目标模式 (Schema)",
          placeholder: "如 APP_OWNER",
          hint: "Oracle 无 schema 连接属性；连接后执行 ALTER SESSION SET CURRENT_SCHEMA",
        };
      default:
        return { label: "目标命名空间", placeholder: "", hint: "" };
    }
  }

  function migTargetType(): string {
    return (state.sources ?? []).find((ds) => ds.id === migTarget)?.type ?? "";
  }

  /** 四种结构发布目标都必须给出命名空间；其它库型不支持结构发布。 */
  function migSchemaRule(): "required" | "unsupported" {
    const type = migTargetType();
    return ["POSTGRESQL", "HGDB", "MYSQL", "SQLSERVER", "ORACLE"].includes(type)
      ? "required"
      : "unsupported";
  }

  /**
   * 生成结构迁移任务：POST /rewrite/migrations 把选中版本冻结成
   * 「目标库 + 目标模式」上的执行顺序；之后在「结构迁移任务」页签内执行、看报告。
   */
  async function createMigration() {
    if (!exportableItems.length || !viewing) return;
    const rule = migSchemaRule();
    if (rule !== "required" || !migSchema.trim()) return;
    const taskId = viewing.task.id;
    const revisionIds = exportableItems.map((i) => i.revisionId);
    await act(async () => {
      await request("/rewrite/migrations", "POST", {
        taskId,
        revisionIds,
        targetDatasourceId: migTarget,
        targetSchema: migSchema.trim(),
      });
      setMigFormOpen(false);
      closeViewing();
      setListTab("migrate");
      setMigRefresh((v) => v + 1);
      setNotice("已生成结构迁移任务，请在该页签执行");
    });
  }

  return (
    <>
      <article className="panel rw-tasks" aria-label="改写与结构迁移任务">
        <header className="rw-task-head">
          <div className="rw-task-title">
            {/* 改写与结构迁移是两条任务线：各自列表、各自报告；入口共用一个页签组。 */}
            <div className="rw-list-tabs" role="tablist" aria-label="任务类型">
              <button
                role="tab"
                aria-selected={listTab === "rewrite"}
                className={`sy-tab-btn${listTab === "rewrite" ? " selected" : ""}`}
                onClick={() => setListTab("rewrite")}
              >
                改写任务
              </button>
              <button
                role="tab"
                aria-selected={listTab === "migrate"}
                className={`sy-tab-btn${listTab === "migrate" ? " selected" : ""}`}
                onClick={() => setListTab("migrate")}
              >
                结构迁移任务
              </button>
            </div>
          </div>
          {listTab === "rewrite" && (
          <div className="rw-task-tools">
            <div className="rw-search rw-task-search">
              <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
                <circle cx="7" cy="7" r="4.4" fill="none" stroke="currentColor" strokeWidth="1.4" />
                <path d="m10.4 10.4 3 3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
              </svg>
              <input
                type="text"
                aria-label="搜索改写任务"
                placeholder="搜索任务名称 / ID"
                value={keyword}
                disabled={busy}
                maxLength={100}
                onChange={(e) => setKeyword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void act(() => load(0));
                  if (e.key === "Escape") {
                    setKeyword("");
                    void act(() => load(0, ""));
                  }
                }}
              />
              {keyword && (
                <button
                  type="button"
                  className="rw-search-clear"
                  aria-label="清空任务搜索"
                  disabled={busy}
                  onClick={() => {
                    setKeyword("");
                    void act(() => load(0, ""));
                  }}
                >
                  ×
                </button>
              )}
            </div>
            <div
              className="rw-segment rw-task-filter"
              role="group"
              aria-label="任务状态筛选"
            >
              {(
                [
                  ["", "全部"],
                  ["PENDING", "待执行"],
                  ["SUCCEEDED", "已完成"],
                  ["FAILED", "有失败"],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  aria-pressed={filter === key}
                  className={`rw-filter-chip${filter === key ? " selected" : ""}`}
                  disabled={busy}
                  onClick={() => setFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              className="rw-btn rw-refresh"
              aria-label="刷新"
              title="刷新任务列表"
              disabled={busy}
              onClick={() => void act(() => load(0))}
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
          )}
        </header>
        <p className="rw-task-sub">
          {listTab === "rewrite"
            ? `${total} 个任务 · 同一任务重复执行只保留最新结果`
            : "从改写报告生成 · 按冻结顺序执行"}
        </p>
        {listTab === "rewrite" ? (
          <>
        <div className="table-wrap rw-task-table-wrap">
          <table className="rw-task-table">
            <thead>
              <tr>
                <th style={{ width: 36 }}>
                  {/* 全选只作用于当前页：跨页勾选靠逐行累积，表头这个勾不制造「全库全选」的错觉。 */}
                  <input
                    type="checkbox"
                    aria-label="全选当前页任务"
                    checked={rows.length > 0 && rows.every((r) => selectedTasks.includes(r.id))}
                    ref={(el) => {
                      if (el)
                        el.indeterminate =
                          rows.some((r) => selectedTasks.includes(r.id)) &&
                          !rows.every((r) => selectedTasks.includes(r.id));
                    }}
                    onChange={(e) =>
                      setSelectedTasks(
                        e.target.checked
                          ? [...new Set([...selectedTasks, ...rows.map((r) => r.id)])]
                          : selectedTasks.filter((id) => !rows.some((r) => r.id === id)),
                      )
                    }
                  />
                </th>
                <th style={{ width: 188 }}>任务</th>
                <th style={{ width: 112 }}>方向</th>
                <th>进度</th>
                <th style={{ width: 56 }}>对象</th>
                <th style={{ width: 132 }}>执行时间</th>
                <th style={{ width: 196 }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((task) => {
                const ran = task.executedAt != null;
                const progress = progressOf(task);
                return (
                  <tr key={task.id} data-task-row={task.id}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`选择任务 ${task.displayName}`}
                        checked={selectedTasks.includes(task.id)}
                        onChange={(e) =>
                          setSelectedTasks(
                            e.target.checked
                              ? [...new Set([...selectedTasks, task.id])]
                              : selectedTasks.filter((id) => id !== task.id),
                          )
                        }
                      />
                    </td>
                    <td>
                      <strong className="rw-task-name" title={task.displayName}>
                        {task.displayName}
                      </strong>
                      <div className="rw-task-sub">
                        {task.schema ?? "模式未知"}
                        {task.threads ? ` · ${task.threads} 线程` : ""}
                        {task.id ? ` · ${task.id.slice(0, 8)}` : ""}
                      </div>
                    </td>
                    <td>
                      <span className="rw-direction">
                        <span className={`rw-dir-row ${task.sourceDialect ? "" : "rw-source-unknown"}`}>
                          {task.sourceDialect
                            ? (DIALECTS[task.sourceDialect] ?? task.sourceDialect)
                            : "来源未知"}
                        </span>
                        <span className="rw-dir-row">
                          <span className="rw-arrow" aria-hidden="true">→</span>
                          {DIALECTS[task.targetDialect] ?? task.targetDialect}
                        </span>
                      </span>
                    </td>
                    <td>
                      {ran || task.status === "RUNNING" ? (
                        <>
                          <div className="rw-progress">
                            <div
                              className={`rw-progress-bar ${task.status === "RUNNING" ? "is-running" : "is-stacked"}`}
                              aria-hidden="true"
                            >
                              {task.status === "RUNNING" ? (
                                <i className="run" style={{ width: `${progress.pct}%` }} />
                              ) : (
                                <>
                                  <i className="ok" style={{ width: `${progress.okPct}%` }} />
                                  <i className="review" style={{ width: `${progress.reviewPct}%` }} />
                                  <i className="failed" style={{ width: `${progress.failedPct}%` }} />
                                </>
                              )}
                            </div>
                            <span className="rw-progress-text">
                              {progress.done}/{progress.total}
                            </span>
                          </div>
                          {/* Which object is being rewritten right now: a bare counter cannot tell
                              a long object from a stuck run. 这句同时替代了已删除的「状态」列。 */}
                          {task.status === "RUNNING" ? (
                            // 执行中：颜色交给 is-running（黑色），文字说清正在处理哪个对象。
                            <div className="rw-progress-note is-running">
                              当前：{task.currentObject ?? "—"}
                            </div>
                          ) : (
                            <div className={`rw-progress-note ${progressNoteTone(task)}`}>
                              {(() => {
                                const segs = progressSegments(task);
                                if (!segs)
                                  // 没有三态计数时（执行失败 / 已取消 / 全部成功）仍走整行语义色。
                                  return progressNote(task);
                                return segs.map((seg, idx) => (
                                  <Fragment key={seg.text}>
                                    {/* 分隔符放在片段外：片段文本保持 "1 成功" 这样的纯内容，
                                        否则 span 文本会带上 " · "，按文本查找和读屏都不干净。 */}
                                    {idx > 0 ? " · " : null}
                                    <span className={`rw-note-seg ${seg.tone}`}>{seg.text}</span>
                                  </Fragment>
                                ));
                              })()}
                            </div>
                          )}
                        </>
                      ) : (
                        <span className="rw-muted">
                          {task.status === "CANCELLED" ? "已取消" : "未执行"}
                        </span>
                      )}
                    </td>
                    <td className="rw-num">{task.objectCount || task.itemTotal || 0}</td>
                    <td
                      className="rw-time"
                      title={
                        task.executedAt
                          ? `创建于 ${formatTime(task.createdAt)}`
                          : "尚未执行"
                      }
                    >
                      {ran ? formatTime(task.executedAt) : "—"}
                    </td>
                    <td>
                      <div className="rw-task-actions">
                        <button
                          className={`rw-btn rw-xs ${ran ? "rw-rerun" : "rw-primary"}`}
                          disabled={busy || running === task.id}
                          title={ran ? "重新执行，旧结果会被最新结果替换" : "执行该任务"}
                          onClick={() => void run(task)}
                        >
                          {running === task.id ? "执行中…" : ran ? "重跑" : "执行"}
                        </button>
                        <button
                          className="rw-btn rw-xs"
                          disabled={busy || !ran}
                          title={ran ? "查看改写报告与迁移结果" : "任务尚未执行"}
                          onClick={() => void openReport(task)}
                        >
                          报告
                        </button>
                        <button
                          className="rw-btn rw-xs rw-quiet"
                          disabled={busy}
                          onClick={() => openEdit(task)}
                        >
                          编辑
                        </button>
                        {confirming === task.id ? (
                          <>
                            <button
                              className="rw-btn rw-xs rw-danger"
                              disabled={busy}
                              onClick={() => void remove(task)}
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
                            onClick={() => setConfirming(task.id)}
                          >
                            删除
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {!rows.length && (
                <tr>
                  <td colSpan={7}>
                    <div className="rw-task-empty">
                      <strong>{keyword ? "没有匹配的任务" : "暂无改写任务"}</strong>
                      <span>
                        {keyword
                          ? "换个任务名称或 ID 再试，或清空搜索"
                          : "在上方选择对象，创建第一条数据库批量改写任务"}
                      </span>
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {selectedTasks.length > 0 && (
          <div className="rw-batch-bar" role="region" aria-label="批量操作">
            {batchConfirm ? (
              <>
                <span className="rw-batch-count">
                  确认删除选中的 <strong>{selectedTasks.length}</strong> 个任务？删除后不可恢复。
                </span>
                <div className="grow" />
                <button
                  className="rw-btn rw-xs rw-danger"
                  disabled={batchBusy != null}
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
                  已选 <strong>{selectedTasks.length}</strong> 个任务
                </span>
                <div className="grow" />
                <button
                  className="rw-btn rw-xs rw-quiet"
                  onClick={() => setSelectedTasks([])}
                >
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
          <span className="rw-foot-meta">每次执行只保留最新结果</span>
          <div className="grow" />
          <label className="rw-pagesize">
            每页
            <select
              aria-label="任务每页条数"
              value={pageSize}
              disabled={busy}
              onChange={(e) => {
                const size = Number(e.target.value);
                setPageSize(size);
                void act(() => load(0, undefined, size));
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
            onClick={() => void act(() => load(page - 1))}
          >
            上一页
          </button>
          <span className="rw-page">
            第 {page + 1} / {Math.max(1, Math.ceil(total / pageSize))} 页
          </span>
          <button
            className="rw-btn rw-xs"
            disabled={busy || (page + 1) * pageSize >= total}
            onClick={() => void act(() => load(page + 1))}
          >
            下一页
          </button>
        </footer>
          </>
        ) : (
          <StructureMigrationList state={state} refreshToken={migRefresh} />
        )}
      </article>

      {editing && (
        <article className="panel" aria-label="编辑改写任务">
          <div className="cardhead">
            <h3>编辑任务</h3>
            <span className="chip neutral">{editing.id.slice(0, 8)}</span>
          </div>
          <div className="hgdb-toolbar">
            <label>
              任务名称
              <input
                aria-label="编辑任务名称"
                value={draft.name}
                disabled={busy}
                size={22}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </label>
            <label>
              目标库
              <select
                aria-label="编辑目标方言"
                value={draft.targetDialect}
                // A task that already produced results cannot be retargeted: the stored candidates
                // were generated for the old target.
                disabled={busy || editing.status !== "PENDING"}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    targetDialect: e.target.value,
                    targetVersion: DEFAULT_VERSION[e.target.value] ?? draft.targetVersion,
                  })
                }
              >
                {Object.entries(DIALECTS)
                  .filter(([key]) => key !== "HGDB")
                  .map(([key, name]) => (
                    <option value={key} key={key}>
                      {name}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              目标版本
              <input
                aria-label="编辑目标版本"
                value={draft.targetVersion}
                disabled={busy || editing.status !== "PENDING"}
                size={6}
                onChange={(e) => setDraft({ ...draft, targetVersion: e.target.value })}
              />
            </label>
            <button className="primary" disabled={busy} onClick={() => void saveEdit()}>
              保存
            </button>
            <button disabled={busy} onClick={() => setEditing(null)}>
              取消
            </button>
          </div>
          {editing.status !== "PENDING" && (
            <p className="small-muted">
              该任务已执行，只能修改名称；如需更换目标库请新建任务，否则已有结果与声明的方向会不一致。
            </p>
          )}
        </article>
      )}

      {viewing && (
        <div
          className="rw-mask"
          role="presentation"
          onClick={(e) => {
            // Clicking the backdrop closes; clicks inside the drawer must not.
            if (e.target === e.currentTarget) closeViewing();
          }}
        >
          <div className="rw-modal" role="dialog" aria-modal="true" aria-label="任务报告">
            <div className="rw-modal-head">
              <div>
                <h3>{viewing.task.displayName}</h3>
                <div className="small-muted">
                  {viewing.task.id.slice(0, 8)} ·{" "}
                  {DIALECTS[viewing.task.sourceDialect ?? ""] ??
                    viewing.task.sourceDialect ??
                    "—"}{" "}
                  → {DIALECTS[viewing.task.targetDialect] ?? viewing.task.targetDialect} ·{" "}
                  {formatTime(viewing.task.executedAt)}
                </div>
              </div>
              <button
                className="mini-link"
                aria-label="关闭报告"
                onClick={closeViewing}
              >
                ✕
              </button>
            </div>
            <div className="rw-modal-body">
              <div className="rw-modal-stats">
                {/* 按四态从当前明细实时统计：任务的 item_ok/item_review 是三态汇总，
                    与筛选栏的四个分组对不上，直接展示会让人以为数字算错了。 */}
                <span>
                  完全改写 <b className="ok">{reportStateCounts.FULL ?? 0}</b>
                </span>
                <span>
                  部分改写 <b className="warn">{reportStateCounts.PARTIAL ?? 0}</b>
                </span>
                <span>
                  需人工审查 <b style={{ color: "#4b63c6" }}>{reportStateCounts.MANUAL ?? 0}</b>
                </span>
                <span>
                  失败 <b className="risk">{reportStateCounts.FAILED ?? 0}</b>
                </span>
                <span className="rw-progress" style={{ marginLeft: "auto", minWidth: 190 }}>
                  <span className="rw-progress-bar" aria-hidden="true">
                    <i
                      style={{
                        width: `${progressOf(viewing.task).pct}%`,
                      }}
                    />
                  </span>
                  <span className="rw-progress-text">
                    {progressOf(viewing.task).done}/{progressOf(viewing.task).total} 已改写
                  </span>
                </span>
              </div>
              {/* 服务端过滤：对象名/模式关键字、对象类型、四态。类型选项来自该任务的真实数据。 */}
              <div className="rw-modal-filters">
                <input
                  type="text"
                  aria-label="检索对象名称或模式"
                  placeholder="检索对象名称 / 模式"
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setReportPage(0);
                    setDetailKey(null);
                  }}
                />
                <select
                  aria-label="报告按对象类型筛选"
                  value={objectTypeFilter}
                  onChange={(e) => {
                    setObjectTypeFilter(e.target.value);
                    setReportPage(0);
                    setDetailKey(null);
                  }}
                >
                  <option value="">全部类型</option>
                  {sortObjectTypes(Object.keys(reportTypeCounts)).map((type) => (
                    <option key={type} value={type}>
                      {objectTypeLabel(type)}（{reportTypeCounts[type]}）
                    </option>
                  ))}
                </select>
                <div className="rw-segment" role="group" aria-label="按状态筛选">
                  {(
                    [
                      ["all", "全部"],
                      ["FULL", "完全改写"],
                      ["PARTIAL", "部分改写"],
                      ["MANUAL", "需人工审查"],
                      ["FAILED", "失败"],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      aria-pressed={stateFilter === key}
                      className={stateFilter === key ? "selected" : ""}
                      onClick={() => {
                        setStateFilter(key);
                        setReportPage(0);
                        setDetailKey(null);
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {/* 批量选择：全选只作用于当前页/全部有候选（revision）的对象。 */}
                <div className="rw-modal-pick" role="group" aria-label="批量选择">
                  <button
                    type="button"
                    className="btn xs"
                    disabled={busy || !selectableOnPage.length}
                    onClick={pickPage}
                  >
                    全选当前页
                  </button>
                  <button
                    type="button"
                    className="btn xs"
                    disabled={busy || !reportSelectable.length}
                    title="选中该任务全部产出了候选的改写对象（已排除改写失败的对象）"
                    onClick={pickAll}
                  >
                    全部改写对象
                  </button>
                  <button
                    type="button"
                    className="btn xs"
                    disabled={busy || !pickedItems.length}
                    onClick={() => setPickedItems([])}
                  >
                    清空
                  </button>
                </div>
                <span className="small-muted">
                  {reportTotal} / {viewing.task.objectCount}
                  {pickedItems.length ? ` · 已选 ${pickedItems.length}` : ""}
                </span>
              </div>
              <div className="table-wrap rw-report-table">
                {/* 列宽固定：说明列吸收多余宽度。表格撑满弹窗宽度后，若让浏览器按内容分配，
                  状态与详情两列会被拉成大片空白，读起来像表格断了。 */}
              <table style={{ tableLayout: "fixed", width: "100%" }}>
                <thead>
                  <tr>
                    <th className="ckcol" />
                    <th style={{ width: 220 }}>对象</th>
                    <th style={{ width: 96 }}>对象类型</th>
                    <th style={{ width: 104 }}>状态</th>
                    <th>说明</th>
                    <th style={{ width: 80 }}>详情</th>
                  </tr>
                </thead>
                  <tbody>
                    {reportPageItems.map((item) => (
                          <tr
                            key={item.inputKey}
                            data-object-detail={item.inputKey}
                            style={{ cursor: "pointer" }}
                            onClick={() => setDetailKey({ kind: "rewrite", key: item.inputKey })}
                          >
                            <td className="ckcol">
                              <input
                                type="checkbox"
                                className="ck"
                                aria-label={`导出${item.inputKey}`}
                                // 只有产出 revision 的行有候选可导出，失败行没有内容可交付。
                                disabled={busy || !item.revisionId}
                                checked={pickedItems.some((picked) => picked.key === item.inputKey)}
                                onClick={(e) => e.stopPropagation()}
                                onChange={(e) =>
                                  setPickedItems((current) =>
                                    e.target.checked
                                      ? [...current, asPicked(item)]
                                      : current.filter((picked) => picked.key !== item.inputKey),
                                  )
                                }
                              />
                            </td>
                            <td className="mono" title={item.inputKey}>
                              {item.inputKey}
                            </td>
                            <td className="small-muted" title={item.objectType ?? ""}>
                              {objectTypeLabel(item.objectType)}
                            </td>
                            <td>
                              <span className={itemChipClass(item)}>{itemLabel(item)}</span>
                            </td>
                            <td className="small-muted" title={item.errorMessage ?? ""}>
                              {item.errorMessage ?? "—"}
                            </td>
                            <td>
                              <button
                                className="btn xs"
                                disabled={busy}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setDetailKey({ kind: "rewrite", key: item.inputKey });
                                }}
                              >
                                查看
                              </button>
                            </td>
                          </tr>
                        ))}
                    {!reportPageItems.length && (
                      <tr>
                        <td colSpan={6}>
                          <div className="small-muted" style={{ padding: "16px 0", textAlign: "center" }}>
                            {reportLoading
                              ? "正在读取对象结果…"
                              : viewing.task.objectCount
                                ? "没有匹配的对象"
                                : "该任务还没有结果"}
                          </div>
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              {/* 服务端分页：total 是过滤后的真实条数，翻页保留全部筛选条件。 */}
              <div className="rw-report-pager">
                <label className="rw-pagesize">
                  每页
                  <select
                    aria-label="报告每页条数"
                    value={reportPageSize}
                    disabled={busy}
                    onChange={(e) => {
                      setReportPageSize(Number(e.target.value));
                      setReportPage(0);
                      setDetailKey(null);
                    }}
                  >
                    <option value={10}>10</option>
                    <option value={20}>20</option>
                    <option value={50}>50</option>
                  </select>
                </label>
                <button
                  className="btn xs"
                  disabled={busy || reportActivePage === 0}
                  onClick={() => {
                    setReportPage(reportActivePage - 1);
                    setDetailKey(null);
                  }}
                >
                  上一页
                </button>
                <span className="small-muted">
                  第 {reportActivePage + 1} / {reportPageCount} 页 · 共 {reportTotal} 条
                </span>
                <button
                  className="btn xs"
                  disabled={busy || reportActivePage + 1 >= reportPageCount}
                  onClick={() => {
                    setReportPage(reportActivePage + 1);
                    setDetailKey(null);
                  }}
                >
                  下一页
                </button>
              </div>
            </div>
              {migFormOpen && (
                <div className="rw-mig-form" aria-label="生成结构迁移任务">
                  <label>
                    目标库
                    <select
                      aria-label="迁移目标库"
                      value={migTarget}
                      onChange={(e) => setMigTarget(e.target.value)}
                    >
                      {migCandidates.map((ds) => (
                        <option value={ds.id} key={ds.id}>
                          {ds.name}（{ds.type}）
                        </option>
                      ))}
                    </select>
                  </label>
                  {migSchemaRule() === "required" && (
                    <label>
                      {migNamespace(migTargetType()).label}
                      {migSchemaOptions.length > 0 ? (
                        /* 目标库的 schema 列表可用时级联下拉：避免手输拼错落到错误的命名空间。 */
                        <select
                          aria-label="迁移目标命名空间"
                          value={migSchema}
                          onChange={(e) => setMigSchema(e.target.value)}
                        >
                          {!migSchema && <option value="">请选择</option>}
                          {migSchemaOptions.map((schema) => (
                            <option value={schema} key={schema}>
                              {schema}
                            </option>
                          ))}
                          {/* 已填值不在列表里时保留该选项，避免覆盖用户已验证的值。 */}
                          {migSchema && !migSchemaOptions.includes(migSchema) && (
                            <option value={migSchema}>{migSchema}（不在列表中）</option>
                          )}
                        </select>
                      ) : (
                        <input
                          aria-label="迁移目标命名空间"
                          value={migSchema}
                          maxLength={128}
                          placeholder={
                            migSchemaLoading ? "正在加载模式列表…" : migNamespace(migTargetType()).placeholder
                          }
                          onChange={(e) => setMigSchema(e.target.value)}
                        />
                      )}
                    </label>
                  )}
                  <span className="small-muted">
                    {migSchemaRule() === "unsupported"
                      ? "该目标暂不支持结构发布（PostgreSQL/HGDB/MySQL/SQL Server/Oracle）"
                      : migNamespace(migTargetType()).hint}
                  </span>
                  <button
                    className="btn sm primary"
                    disabled={
                      busy ||
                      !migTarget ||
                      migSchemaRule() !== "required" ||
                      !migSchema.trim()
                    }
                    onClick={() => void createMigration()}
                  >
                    生成
                  </button>
                  <button
                    className="btn sm"
                    disabled={busy}
                    onClick={() => setMigFormOpen(false)}
                  >
                    取消
                  </button>
                </div>
              )}
            <div className="rw-modal-foot">
              <span className="small-muted">改写报告保留该任务最新一次执行</span>
              <div style={{ flex: 1 }} />
              {/* 导出与结构迁移随结果表一起搬到报告里：核对候选之后的下一步，不能丢。 */}
              <button
                className="btn sm"
                disabled={busy}
                title="导出该任务全部通过目标语法的候选 DDL（ZIP 内含 ddl-full.sql）"
                onClick={() => void exportAll()}
              >
                全量导出
              </button>
              <button
                className="btn sm"
                disabled={busy || pickedItems.length === 0}
                onClick={() => void exportSelection()}
              >
                导出选中
              </button>
              {/* 有选中对象即可生成：目标方言/目标库的硬校验由后端执行，前端不再替用户预判。 */}
              <button
                className="btn sm primary"
                disabled={busy || pickedItems.length === 0}
                title={
                  pickedItems.length
                    ? "生成到指定目标库/模式，冻结执行顺序"
                    : "先勾选要迁移的对象"
                }
                onClick={openMigForm}
              >
                生成结构迁移任务
              </button>
              <button className="btn sm" disabled={busy} onClick={closeViewing}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 对象详情：叠在报告之上的居中弹窗。数据按 key 从最新的 items 里取，
          这样保存候选或单对象重跑之后弹窗会自动显示新结果。 */}
      {viewing && detailKey && (
        <div
          className="rw-obj-mask"
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              setDetailKey(null);
              setEditingKey(null);
            }
          }}
        >
          <div className="rw-obj-modal" role="dialog" aria-modal="true" aria-label="对象详情">
            {(() => {
              const item = reportItems.find((i) => i.inputKey === detailKey.key);
              if (!item) return null;
              return (
                <>
                  <div className="rw-modal-head">
                    <div>
                      <h3>{item.inputKey}</h3>
                      <div className="small-muted">
                        改写结果 · {itemLabel(item)}
                        {item.errorMessage ? ` · ${item.errorMessage}` : ""}
                      </div>
                    </div>
                    <button
                      className="mini-link"
                      aria-label="关闭对象详情"
                      onClick={() => {
                        setDetailKey(null);
                        setEditingKey(null);
                      }}
                    >
                      ✕
                    </button>
                  </div>
                  <div className="rw-obj-body">
                    {/* 属性区：类型、状态、摘要与生成时间是判断对象是否可交付的依据。
                        原先只有 DDL 正文，用户必须自己比对才能确认改的是哪个对象。 */}
                    <dl className="rw-detail-meta">
                      <div>
                        <dt>对象类型</dt>
                        <dd>{objectTypeLabel(item.objectType)}</dd>
                      </div>
                      <div>
                        <dt>改写状态</dt>
                        <dd>{itemLabel(item)}</dd>
                      </div>
                      <div>
                        <dt>引擎判定</dt>
                        <dd>{item.engineStatus || "—"}</dd>
                      </div>
                      <div>
                        <dt>错误码</dt>
                        <dd>{item.errorCode || "—"}</dd>
                      </div>
                      <div>
                        <dt>源 DDL 摘要</dt>
                        <dd className="mono">{item.sourceHash?.slice(0, 16) || "—"}</dd>
                      </div>
                      <div>
                        <dt>候选摘要</dt>
                        <dd className="mono" title={item.sha256 ?? ""}>
                          {item.sha256?.slice(0, 16) || "—"}
                        </dd>
                      </div>
                      <div>
                        <dt>候选版本</dt>
                        <dd className="mono" title={item.revisionId ?? ""}>
                          {item.revisionId?.slice(0, 8) || "—"}
                        </dd>
                      </div>
                      <div>
                        <dt>生成时间</dt>
                        <dd>{formatTime(item.revisionCreatedAt)}</dd>
                      </div>
                    </dl>
                    <div className="rw-detail">
                      <div className="rw-detail-cols">
                        <div className="rw-detail-pane">
                          <div className="rw-detail-head">源 DDL</div>
                          <SqlCodeBlock
                            sql={item.sourceSql}
                            className="rw-detail-code"
                            ariaLabel="源 DDL"
                            emptyText="（未采集到源 DDL）"
                          />
                        </div>
                        <div className="rw-detail-pane">
                          <div className="rw-detail-head">
                            目标 DDL
                            <span className="small-muted">{itemLabel(item)}</span>
                          </div>
                          <SqlCodeBlock
                            sql={item.targetSql}
                            className="rw-detail-code"
                            ariaLabel="目标 DDL"
                            emptyText="（没有生成的候选）"
                          />
                        </div>
                      </div>
                      {editingKey === item.inputKey && (
                        <div className="rw-detail-edit">
                          {/* 手工改候选是编辑语义，用带高亮的编辑器而不是裸 textarea：
                              改的是 SQL，看不见关键字和类型等于闭眼改代码。
                              这里只提供高亮，不提供格式化 —— 明细区的值会被提交保存，
                              排版按钮会把用户的 SQL 真正改掉。 */}
                          <SqlEditor
                            ariaLabel={`修改${item.inputKey}的候选 SQL`}
                            disabled={busy}
                            value={draftSql}
                            onChange={setDraftSql}
                          />
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="rw-modal-foot">
                    <span className="small-muted">
                      {item.errorMessage ? `原因：${item.errorMessage}` : "人工修改后状态回到需人工审查"}
                    </span>
                    <div style={{ flex: 1 }} />
                    {editingKey === item.inputKey ? (
                      <>
                        <button
                          className="btn sm"
                          disabled={busy}
                          onClick={() => setEditingKey(null)}
                        >
                          取消
                        </button>
                        <button
                          className="btn sm primary"
                          disabled={busy || !draftSql.trim()}
                          onClick={() => void saveObjectSql(item.inputKey)}
                        >
                          保存修改
                        </button>
                      </>
                    ) : (
                      <button
                        className="btn sm"
                        disabled={busy || !item.targetSql}
                        onClick={() => beginEdit(item)}
                      >
                        修改候选
                      </button>
                    )}
                    <button
                      className="btn sm primary"
                      disabled={busy}
                      onClick={() => void rerun(item.inputKey)}
                    >
                      重新执行
                    </button>
                    <button className="btn sm" disabled={busy} onClick={() => setDetailKey(null)}>
                      关闭
                    </button>
                  </div>
                </>
              );
            })()}
          </div>
        </div>
      )}
    </>
  );
}