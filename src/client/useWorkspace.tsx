import React, { useEffect, useRef, useState } from "react";
import { startEventStream, useStreamEvent } from "./eventStream.ts";
import {
  ApiError,
  request,
  type Agent,
  type Datasource,
  type Overview,
  type Plan,
  type Retention,
  type Revision,
  type Row,
} from "./api.ts";
import { type Tab } from "./types.ts";
import type { ManagedInstances } from "./api.ts";
const emptySource = {
  name: "",
  type: "POSTGRESQL",
  host: "127.0.0.1",
  port: 5432,
  databaseName: "",
  username: "",
  password: "",
  environment: "TEST",
  readOnly: true,
};
export function useWorkspace() {
  const pending = useRef(0);
  // Tab-scoped data is loaded once per visit; switching back no longer re-fetches.
  const loadedTabs = useRef<Set<Tab>>(new Set());
  // Which instance the loaded report page belongs to. Re-entering 巡检 is a no-op unless the
  // instance changed elsewhere, in which case the cached page would attribute reports to the wrong
  // database.
  const reportsFor = useRef<string | null>(null);
  /** 冷启动首屏重试计数：插件路由比界面晚注册时，/runtime/service 会短暂失败。 */
  const retryRef = useRef(0);
  const [tab, setTab] = useState<Tab>("总览");
  const [sourceFormOpen, setSourceFormOpen] = useState(false);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const [health, setHealth] = useState<Row>(),
    [runtime, setRuntime] = useState<Row>(),
    [sources, setSources] = useState<Datasource[]>([]),
    [drivers, setDrivers] = useState<Row[]>([]);
  const [selected, setSelected] = useState(""),
    [draft, setDraft] = useState(emptySource),
    [objects, setObjects] = useState<Row[]>([]),
    [page, setPage] = useState(0),
    [result, setResult] = useState<unknown>();
  // SSH endpoints for server-metric collection, keyed by datasource id.
  // The Java API has no SSH storage endpoint, so this stays session-scoped.
  const [serverMetrics, setServerMetrics] = useState<
    Record<
      string,
      { host: string; port: number; user: string; password: string }
    >
  >({});
  const [audits, setAudits] = useState<Row[]>([]),
    [samples, setSamples] = useState<Row[]>([]),
    [reports, setReports] = useState<Row[]>([]),
    [reportsTotal, setReportsTotal] = useState(0),
    [reportsPage, setReportsPage] = useState(0),
    // Latest real sample per datasource, from GET /monitor/summary. Used only to
    // derive the monitor health label; no fabricated value stands in for a
    // missing sample.
    [monitorLatest, setMonitorLatest] = useState<Row[]>([]);
  /**
   * 默认示例刻意给一个"有东西可改"的对象，而不是一行 CREATE TABLE。
   *
   * <p>改写工作台的第一屏就是它的说明书：把 CTE、TOP、嵌套 IIF/ISNULL、
   * GETDATE 这些真正需要跨库翻译的写法摆出来，用户一眼就看到工具能做什么；
   * 一行建表语句改写前后几乎一样，反而让人以为它只会加引号。
   *
   * <p>这段 SQL 是拿真实改写链路跑过的（SQLSERVER→POSTGRESQL 得到
   * VIEW + COALESCE + CASE + clock_timestamp，状态为可改写）。示例落到"需人工
   * 复核"会让首屏第一印象变成"这工具不敢保证"，而实际能干净翻过去的写法
   * 才说明能力边界在哪。
   */
  const [sourceSql, setSourceSql] = useState(
      [
        "-- 客户订单汇总视图：CTE + TOP + 嵌套 IIF/ISNULL + GETDATE",
        "CREATE VIEW dbo.v_customer_order_stats AS",
        "WITH paid_orders AS (",
        "    SELECT o.id, o.customer_id, o.amount, o.order_date",
        "    FROM dbo.orders o",
        "    WHERE o.status = 'PAID'",
        ")",
        "SELECT TOP 100 c.id AS customer_id,",
        "       c.name AS customer_name,",
        "       ISNULL(c.level, 'NORMAL') AS customer_level,",
        "       COUNT(p.id) AS order_count,",
        "       ISNULL(SUM(p.amount), 0) AS total_amount,",
        "       MAX(p.order_date) AS last_order_at,",
        "       IIF(SUM(p.amount) > 10000, 'VIP', IIF(SUM(p.amount) > 3000, 'ACTIVE', 'SILENT')) AS grade,",
        "       GETDATE() AS snapshot_at",
        "FROM dbo.customers c",
        "LEFT JOIN paid_orders p ON p.customer_id = c.id",
        "WHERE c.deleted = 0",
        "GROUP BY c.id, c.name, c.level",
        "HAVING COUNT(p.id) > 0",
        "ORDER BY total_amount DESC;",
      ].join("\n"),
    ),
    [dialect, setDialect] = useState("SQLSERVER");
  const [targetDialect, setTargetDialect] = useState("POSTGRESQL"),
    [sourceVersion, setSourceVersion] = useState("16"),
    [targetVersion, setTargetVersion] = useState("16"),
    // Empty by design: rewritten SQL never carries a schema prefix; the target schema is bound at
    // deployment time through the JDBC connection. See DeploymentService / DatasourceService.connect.
    [targetSchema, setTargetSchema] = useState(""),
    [editBase, setEditBase] = useState<Revision>();
  const [candidate, setCandidate] = useState(""),
    [parentRevisionId, setParentRevisionId] = useState<string>(),
    [revision, setRevision] = useState<Revision>(),
    [plan, setPlan] = useState<Plan>(),
    [executionKey, setExecutionKey] = useState("");
  const [agents, setAgents] = useState<Agent[]>([]),
    [retention, setRetention] = useState<Retention>(),
    [sync, setSync] = useState<Row>();
  /**
   * Governance decided by the backend, not by this browser tab. `monitorOn` used
   * to live only in React state, so a reload silently dropped every instance out
   * of monitoring while the collector kept its own schedule. The map below is the
   * single source of truth and is refreshed whenever governance changes.
   */
  const [managed, setManaged] = useState<ManagedInstances>();
  // Dashboard statistics from GET /overview, loaded on 总览 visit / manual refresh.
  const [overview, setOverview] = useState<Overview>();
  // Cross-tab deep link: Overview sets a task id, the target tab consumes it.
  const [focusSyncTask, setFocusSyncTask] = useState<string | null>(null);
  const [focusRewriteTask, setFocusRewriteTask] = useState<string | null>(null);
  /** 总览「结构迁移未执行」点进来的计划 ID：结构迁移列表按此打开报告。 */
  const [focusMigration, setFocusMigration] = useState<string | null>(null);
  const [focusRewriteView, setFocusRewriteView] = useState<"rewrite" | "migrate">("rewrite");
  function jumpToSyncTask(taskId: string) {
    setFocusSyncTask(taskId);
    setTab("迁移");
  }
  function jumpToRewrite(taskId?: string, view: "rewrite" | "migrate" = "rewrite") {
    setFocusRewriteTask(taskId ?? null);
    setFocusRewriteView(view);
    setTab("SQL 改写");
  }
  /** 结构迁移任务按计划 ID 打开：切到「结构迁移任务」页签并展开该计划报告。 */
  function jumpToMigration(planId?: string) {
    setFocusRewriteTask(null);
    setFocusMigration(planId ?? null);
    setFocusRewriteView("migrate");
    setTab("SQL 改写");
  }

  async function act(work: () => Promise<void>) {
    pending.current++;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败");
    } finally {
      pending.current--;
      setBusy(pending.current > 0);
    }
  }
  // Governance decided by the backend, not by this browser tab. The switch used
  // to live only in React state, so a reload silently dropped every instance out
  // of monitoring while the collector kept its own schedule.
  const monitorOn = React.useMemo<Record<string, boolean>>(() => {
    const map: Record<string, boolean> = {};
    for (const item of managed?.items ?? [])
      map[item.datasourceId] = item.monitorEnabled;
    return map;
  }, [managed]);
  const inspectionOn = React.useMemo<Record<string, boolean>>(() => {
    const map: Record<string, boolean> = {};
    for (const item of managed?.items ?? [])
      map[item.datasourceId] = item.inspectionEnabled;
    return map;
  }, [managed]);
  /**
   * Monitor health per datasource, derived strictly from the last real sample:
   * VALID means the collector reached the instance and read every metric. A
   * missing sample is reported as pending, never as healthy.
   */
  const monitorHealth = React.useMemo<
    Record<string, { label: string; cls: string }>
  >(() => {
    const map: Record<string, { label: string; cls: string }> = {};
    for (const sample of monitorLatest) {
      const id = String(sample.datasourceId ?? "");
      if (!id) continue;
      const quality = String(sample.quality ?? "");
      map[id] =
        quality === "VALID"
          ? // The default chip is the green "healthy" style.
            { label: "监控正常", cls: "" }
          : // Red: the collector could not read the instance.
            { label: "监控异常", cls: "risk" };
    }
    return map;
  }, [monitorLatest]);
  /** Persists governance for one instance and refreshes every derived view. */
  async function setGovernance(
    datasourceId: string,
    next: { monitorEnabled: boolean; inspectionEnabled: boolean },
  ) {
    await act(async () => {
      await request(`/settings/instances/${datasourceId}`, "PUT", next);
      setManaged(await request<ManagedInstances>("/settings/instances"));
      setNotice(
        next.monitorEnabled
          ? "已纳入监控：该实例将按平台统一采集周期取样"
          : next.inspectionEnabled
            ? "已纳入巡检"
            : "已移出纳管范围",
      );
    });
  }
  /**
   * Loads one page of inspection reports for the current instance.
   *
   * <p>Reports are server-paginated (§18) because the schedule keeps producing them: a fixed
   * {@code LIMIT 30} made older reports unreachable instead of merely far down a list.
   */
  async function loadReports(nextPage: number, datasourceId?: string) {
    const id = datasourceId ?? selected;
    const query = new URLSearchParams({
      page: String(Math.max(0, nextPage)),
      pageSize: "10",
    });
    if (id) query.set("datasourceId", id);
    const data = await request<{
      items?: Row[];
      total?: number;
      page?: number;
    }>(`/inspection/reports?${query.toString()}`);
    const items = data.items ?? [];
    const total = data.total ?? 0;
    // Retention can empty the page the operator is standing on. Falling back to page 0 keeps the
    // selector usable instead of showing "no reports" while the history is non-empty.
    if (items.length === 0 && total > 0 && nextPage > 0) {
      await loadReports(0, id);
      return;
    }
    reportsFor.current = id || "";
    setReports(items);
    setReportsTotal(total);
    setReportsPage(data.page ?? Math.max(0, nextPage));
  }

  /** Loads the data owned by a single tab. Called at most once until refresh(). */
  async function loadTabData(name: Tab, datasourceId?: string) {
    if (name === "总览") setOverview(await request<Overview>("/overview"));
    else if (name === "配置中心")
      // One configuration document plus the governed-instance list: the page
      // shows both, so fetching only the retention half would leave the scope
      // panel guessing.
      setManaged(await request<ManagedInstances>("/settings/instances"));
    else if (name === "Agent")
      setAgents(await request<Agent[]>("/agents/capabilities"));
    else if (name === "迁移")
      setSync(await request<Row>("/sync/capabilities"));
    else if (name === "巡检") await loadReports(0, datasourceId);
    else if (name === "监控")
      // Latest real sample per instance: drives the monitor health label only.
      setMonitorLatest(await request<Row[]>("/monitor/summary"));
  }
  function isDataTab(name: Tab) {
    return (
      name === "总览" ||
      name === "配置中心" ||
      name === "Agent" ||
      name === "迁移" ||
      name === "巡检" ||
      name === "监控"
    );
  }
  async function refresh() {
    // The runtime control endpoint is served by the Host, not the JVM, so it is
    // readable even when Java is down. Business data must not be requested in that
    // state: it would fail the whole refresh and leave the workspace blank.
    /*
     * 冷启动时插件路由可能比首屏晚几十毫秒注册，这一次 /runtime/service 会抛
     * 5xx/503/网络错。此时服务其实马上就绪，但界面不会自己再试，于是停在空白态——
     * 用户看到的「操作失败」其实只代表「差一点赶上」。
     *
     * 这里做一次有限重试（1s/2s/4s，共 3 次），只在「请求失败或明确未就绪」时触发：
     * 真正的运行失败（available=false）仍如实呈现，不掩盖问题。
     */
    let service: Row;
    try {
      service = await request<Row>("/runtime/service");
    } catch (failure) {
      if (failure instanceof ApiError && ["AUTH_REQUIRED", "NO_PERMISSION"].includes(failure.code)) throw failure;
      if (retryRef.current < 3) {
        const delayMs = 1000 * 2 ** retryRef.current;
        retryRef.current += 1;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return refresh();
      }
      retryRef.current = 0;
      throw failure;
    }
    retryRef.current = 0;
    setRuntime(service);
    if (!service.available) {
      setHealth(undefined);
      setSources([]);
      setDrivers([]);
      setAudits([]);
      loadedTabs.current.clear();
      return;
    }
    const [h, ds, dr, recent, governed] = await Promise.all([
      request<Row>("/runtime/health"),
      // 18 节契约：启动取一整页（pageSize=50 服务端上限）；旧后端返回裸数组时兜底
      request<{ items: Datasource[] } | Datasource[]>(
        "/datasources?page=0&pageSize=50",
      ).catch(() => undefined),
      request<Row[]>("/drivers"),
      request<Row[]>("/tasks/recent"),
      // Governance is loaded with the bootstrap so the datasource page can render
      // its switches and the monitor page can filter without a second round trip.
      request<ManagedInstances>("/settings/instances").catch(() => undefined),
    ]);
    setHealth(h);
    const list = Array.isArray(ds) ? ds : (ds?.items ?? []);
    setSources(list);
    setDrivers(dr);
    setAudits(recent);
    if (governed) setManaged(governed);
    // Land on the instance most recently placed under inspection instead of an empty picker:
    // the page's whole content is one instance's report, so "请选择数据源" only delays the reader.
    const next = selected || newestInspected(list, governed);
    if (next !== selected) setSelected(next);
    // A manual refresh invalidates every cached tab; reload the active one now.
    loadedTabs.current.clear();
    if (isDataTab(tab)) {
      await loadTabData(tab, next || undefined);
      loadedTabs.current.add(tab);
    }
  }

  /** Newest instance under inspection governance; datasources carry no creation time, so use it. */
  function newestInspected(list: Datasource[], governed?: ManagedInstances): string {
    const inspected = (governed?.items ?? []).filter((item) => item.inspectionEnabled);
    if (!inspected.length) return "";
    const byId = new Map(list.map((ds) => [ds.id, ds]));
    return inspected
      .filter((item) => byId.has(item.datasourceId))
      .sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")))[0]
      ?.datasourceId ?? "";
  }
  useEffect(() => {
    void act(refresh);
    startEventStream();
  }, []);
  useEffect(() => {
    if (!runtime?.available) return;
    if (loadedTabs.current.has(tab)) {
      // Reports are instance-scoped: a page loaded for another instance must not stay on screen.
      // Same instance means the cached page is still valid, so no request is made.
      if (tab === "巡检" && reportsFor.current !== selected)
        void act(() => loadReports(0));
      return;
    }
    loadedTabs.current.add(tab);
    // Only data-owning tabs issue requests; other tabs must not flip `busy`
    // (that would momentarily disable their action buttons on entry).
    if (isDataTab(tab)) void act(() => loadTabData(tab));
  }, [tab, Boolean(runtime?.available)]);
  const tabRef = useRef(tab);
  tabRef.current = tab;
  // 总览的告警徽标跟随实时流：新告警只在该 Tab 打开时刷新其数据。
  useStreamEvent("monitor.alert", () => {
    if (tabRef.current === "总览") void loadTabData("总览");
  });
  function clearPlan() {
    setPlan(undefined);
    setExecutionKey("");
  }
  function pick(id: string) {
    setSelected(id);
    setObjects([]);
    setSamples([]);
    setResult(undefined);
    setPage(0);
    clearPlan();
    // Reports are scoped by instance on the server; without this the page would keep showing the
    // previous instance's newest page until the tab is re-entered.
    if (tabRef.current === "巡检") void act(() => loadReports(0, id));
  }
  const picker = (
    <label>
      当前数据源
      <select
        aria-label="当前数据源"
        value={selected}
        disabled={busy}
        onChange={(e) => pick(e.target.value)}
      >
        <option value="">请选择数据源</option>
        {sources.map((ds) => (
          <option value={ds.id} key={ds.id}>
            {ds.name} · {ds.type}
          </option>
        ))}
      </select>
    </label>
  );
  // 巡检只对已开启巡检的数据源有意义；未开启的实例不进下拉，避免选了也拿不到报告。
  const inspectionPicker = (
    <label>
      数据源
      <select
        aria-label="数据源"
        value={inspectionOn[selected] ? selected : ""}
        disabled={busy}
        onChange={(e) => pick(e.target.value)}
      >
        <option value="">请选择开启巡检的数据源</option>
        {sources
          .filter((ds) => inspectionOn[ds.id])
          .map((ds) => (
            <option value={ds.id} key={ds.id}>
              {ds.name} · {ds.type}
            </option>
          ))}
      </select>
    </label>
  );
  const selectedSource = sources.find((ds) => ds.id === selected);
  function download() {
    const url = URL.createObjectURL(
      new Blob([candidate], { type: "text/plain;charset=utf-8" }),
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = `hgdb-${revision?.revisionId ?? "candidate"}.sql`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return {
    tab,
    setTab,
    sourceFormOpen,
    setSourceFormOpen,
    busy,
    setBusy,
    error,
    setError,
    notice,
    setNotice,
    health,
    setHealth,
    runtime,
    setRuntime,
    sources,
    setSources,
    monitorOn,
    inspectionOn,
    monitorHealth,
    managed,
    setManaged,
    setGovernance,
    serverMetrics,
    setServerMetrics,
    drivers,
    setDrivers,
    selected,
    setSelected,
    draft,
    setDraft,
    objects,
    setObjects,
    page,
    setPage,
    result,
    setResult,
    audits,
    setAudits,
    samples,
    setSamples,
    reports,
    setReports,
    reportsTotal,
    reportsPage,
    loadReports,
    sourceSql,
    setSourceSql,
    dialect,
    setDialect,
    targetDialect,
    setTargetDialect,
    sourceVersion,
    setSourceVersion,
    targetVersion,
    setTargetVersion,
    targetSchema,
    setTargetSchema,
    editBase,
    setEditBase,
    candidate,
    setCandidate,
    parentRevisionId,
    setParentRevisionId,
    revision,
    setRevision,
    plan,
    setPlan,
    executionKey,
    setExecutionKey,
    agents,
    setAgents,
    retention,
    setRetention,
    sync,
    setSync,
    overview,
    setOverview,
    focusSyncTask,
    setFocusSyncTask,
    focusRewriteTask,
    setFocusRewriteTask,
    focusMigration,
    setFocusMigration,
    focusRewriteView,
    jumpToSyncTask,
    jumpToRewrite,
    jumpToMigration,
    act,
    refresh,
    clearPlan,
    pick,
    picker,
    inspectionPicker,
    selectedSource,
    download,
  };
}
export type WorkspaceState = ReturnType<typeof useWorkspace>;
