import React, { useEffect, useRef, useState } from "react";
import { ApiError, request, type Datasource, type Row } from "../api.ts";
import type { WorkspaceState } from "../useWorkspace.tsx";
import { supportsGovernance } from "../governance.ts";
const emptySource = {
  name: "",
  type: "POSTGRESQL",
  host: "127.0.0.1",
  port: 5432,
  databaseName: "",
  username: "",
  password: "",
  environment: "TEST",
  readOnly: false,
};
const emptySsh = {
  collect: false,
  host: "",
  port: 22,
  user: "",
  password: "",
};

// Masked input with a reveal toggle; one-time-code keeps browser password
// managers from attaching their autofill panel to the field.
function PasswordField({
  label,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (next: string) => void;
  placeholder?: string;
}) {
  const [show, setShow] = useState(false);
  return (
    <label>
      {label}
      <span className="pwd-wrap">
        <input
          required
          placeholder={placeholder}
          type={show ? "text" : "password"}
          autoComplete="one-time-code"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
        <button
          type="button"
          className="pwd-eye"
          aria-label={show ? `隐藏${label}` : `明文查看${label}`}
          aria-pressed={show}
          onClick={() => setShow((s) => !s)}
        >
          <svg
            viewBox="0 0 24 24"
            width="15"
            height="15"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z" />
            <circle cx="12" cy="12" r="2.6" />
            {show && <line x1="4" y1="20" x2="20" y2="4" />}
          </svg>
        </button>
      </span>
    </label>
  );
}
// Environment badge follows the prototype palette: production is the
// high-attention red, dev/test are informational blue.
const ENV_BADGE: Record<string, [string, string]> = {
  DEVELOPMENT: ["开发", "blue"],
  TEST: ["测试", "blue"],
  PRODUCTION: ["生产", "risk"],
};
/**
 * The wire value stays the uppercase enum; the list shows the vendor spelling.
 * `tone` only picks the dot colour, so the row reads as one database family
 * without turning the column into a rainbow of badges.
 */
const TYPE_META: Record<string, { label: string; tone: string }> = {
  POSTGRESQL: { label: "PostgreSQL", tone: "pg" },
  HGDB: { label: "HGDB", tone: "hgdb" },
  MYSQL: { label: "MySQL", tone: "mysql" },
  ORACLE: { label: "Oracle", tone: "oracle" },
  SQLSERVER: { label: "SQL Server", tone: "mssql" },
};
function typeLabel(type: string) {
  return TYPE_META[type]?.label ?? type;
}
const DRIVER_STATUS: Record<string, [string, string]> = {
  LOADED: ["已装载", "ok"],
  MISSING: ["未安装", "fail"],
};
/**
 * One host + port + database is one physical database. The Java service enforces
 * this rule; the UI repeats the check so a duplicate is refused before a round
 * trip and the operator sees which existing entry owns the target.
 */
/**
 * Masks the middle two octets of an IPv4 address for list display.
 *
 * <p>The list is a browsing surface, not the place to read a full endpoint: the edit
 * form and the connection-test error still carry the real host, so masking here does
 * not block any operation. Hostnames and IPv6 are left as-is — replacing part of a
 * name would describe a different target instead of hiding one.
 */
function maskHost(host: string): string {
  const parts = (host ?? "").trim().split(".");
  if (parts.length !== 4) return host;
  if (!parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return host;
  return `${parts[0]}.*.*.${parts[3]}`;
}
function endpointKey(source: {
  host?: string;
  port?: number;
  databaseName?: string;
}) {
  return [
    (source.host ?? "").trim().toLowerCase(),
    String(source.port ?? ""),
    (source.databaseName ?? "").trim().toLowerCase(),
  ].join("|");
}
export function DatasourceTab({ state }: { state: WorkspaceState }) {
  const {
    busy,
    setNotice,
    sources,
    drivers,
    draft,
    setDraft,
    act,
    refresh,
    setTab,
    pick,
    selected,
    monitorOn,
    inspectionOn,
    setGovernance,
    serverMetrics,
    setServerMetrics,
    sourceFormOpen,
    setSourceFormOpen,
  } = state;
  const [view, setView] = useState<"connections" | "drivers">("connections");
  /**
   * 连接列表分页（18 节）：page 从 0 起、pageSize 10/20/50、keyword 服务端过滤。
   * 列表数据独立于 workspace 的 sources：后者是给各页下拉用的前 50 条，
   * 表格必须按页取，不能拿它切片。
   */
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(10);
  const [keyword, setKeyword] = useState("");
  // 输入即搜会让每个按键发一次请求；250ms 防抖后再交给服务端过滤。
  const [appliedKeyword, setAppliedKeyword] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setAppliedKeyword(keyword), 250);
    return () => clearTimeout(timer);
  }, [keyword]);
  const [pageItems, setPageItems] = useState<Datasource[]>([]);
  const [total, setTotal] = useState(0);
  const [listError, setListError] = useState("");
  const [listLoading, setListLoading] = useState(true);
  // 工具栏的刷新按钮只改这个计数器；重新取数仍然走下面同一个 effect。
  const [reloadKey, setReloadKey] = useState(0);
  // Connection status is honest: it only reflects a real test run in this
  // session; the backend does not persist a status field.
  const [testStatus, setTestStatus] = useState<Record<string, "ok" | "fail">>(
    {},
  );
  /**
   * Which datasource the open form edits. Empty means "新增". The form is the
   * same component in both modes so the field rules cannot drift apart, and the
   * revision is carried along as the expected version the operator was looking
   * at: the service rejects the save when someone else edited the row first.
   */
  const [editing, setEditing] = useState<{ id: string; revision: number }>();
  // Guards the async credential reads: a response for a row the operator has already left must not
  // overwrite the currently open form.
  const editingIdRef = useRef("");
  const [ssh, setSsh] = useState(emptySsh);
  /**
   * Blocking alert for a refused save; kept separate from the top banner so the
   * form stays open and the operator cannot mistake it for a save. The kind picks
   * the recovery hint: a duplicate endpoint is fixed by editing the target, a
   * stale revision is fixed by reloading the row.
   */
  const [saveAlert, setSaveAlert] = useState<
    { kind: "DUPLICATE" | "STALE"; message: string } | undefined
  >();
  /**
   * Batch-selection state. The list is one server page (up to 50 rows), so "select
   * all" means every row the operator can currently see; ids removed from `sources`
   * drop out of the selection automatically because it is derived from the list.
   */
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [confirming, setConfirming] = useState("");
  // 每次 workspace 刷新都重新取当前页：新增/删除/改名后页码与总数都要以后端为准。
  useEffect(() => {
    let stopped = false;
    const params = new URLSearchParams({
      page: String(page),
      pageSize: String(pageSize),
    });
    if (appliedKeyword.trim()) params.set("keyword", appliedKeyword.trim());
    setListLoading(true);
    void request<{ items?: Datasource[]; total?: number } | Datasource[]>(
      `/datasources?${params.toString()}`,
    )
      .then((payload) => {
        if (stopped) return;
        const items = Array.isArray(payload) ? payload : (payload.items ?? []);
        const count = Array.isArray(payload)
          ? payload.length
          : (payload.total ?? items.length);
        const lastPage = Math.max(0, Math.ceil(count / pageSize) - 1);
        // 末页被删空时回退到最后一个有数据的页（18 节）。
        if (items.length === 0 && count > 0 && page > lastPage) {
          setPage(lastPage);
          return;
        }
        setPageItems(items);
        setTotal(count);
        setListError("");
        setListLoading(false);
      })
      .catch((failure) => {
        if (stopped) return;
        setPageItems([]);
        setTotal(0);
        setListError(
          failure instanceof Error ? failure.message : String(failure),
        );
        setListLoading(false);
      });
    return () => {
      stopped = true;
    };
  }, [page, pageSize, appliedKeyword, sources, reloadKey]);
  const [batchConfirmOpen, setBatchConfirmOpen] = useState(false);
  /**
   * Inline verdicts of the form's two connection tests. They live next to the
   * fields they describe instead of in the top banner, because the form stays
   * open either way and a banner would look like a save result.
   */
  const [dbTest, setDbTest] = useState<
    { status: "ok" | "fail"; message: string } | undefined
  >();
  const [sshTest, setSshTest] = useState<
    { status: "ok" | "fail"; message: string } | undefined
  >();
  const [dbTesting, setDbTesting] = useState(false);
  const [sshTesting, setSshTesting] = useState(false);
  // A verdict describes the configuration it was taken against; editing any
  // field makes the previous one stale, so it disappears with the old values.
  useEffect(() => setDbTest(undefined), [draft]);
  useEffect(() => setSshTest(undefined), [ssh]);
  function testDatabaseConnection() {
    setDbTesting(true);
    void (async () => {
      try {
        // The id lets the service fall back to the stored credential when the
        // password field is untouched; a new row sends none and must carry one.
        const result = await request<Row>("/datasources/test-connection", "POST", {
          ...draft,
          id: editing?.id ?? "",
        });
        setDbTest({
          status: "ok",
          message: `${result.database} ${result.version} · ${result.elapsedMs}ms`,
        });
      } catch (reason) {
        setDbTest({
          status: "fail",
          message: reason instanceof Error ? reason.message : "连接测试失败",
        });
      } finally {
        setDbTesting(false);
      }
    })();
  }
  function testSshConnection() {
    setSshTesting(true);
    void (async () => {
      try {
        const result = await request<Row>("/datasources/ssh-test", "POST", {
          host: ssh.host,
          port: ssh.port,
          user: ssh.user,
          password: ssh.password,
        });
        setSshTest({
          status: "ok",
          message: `已认证 ${result.banner} · ${result.elapsedMs}ms`,
        });
      } catch (reason) {
        setSshTest({
          status: "fail",
          message: reason instanceof Error ? reason.message : "SSH 测试失败",
        });
      } finally {
        setSshTesting(false);
      }
    })();
  }
  function testChip(verdict: typeof dbTest) {
    if (!verdict) return null;
    return (
      <span className={verdict.status === "ok" ? "chip" : "chip risk"}>
        {verdict.message}
      </span>
    );
  }
  // 勾选跨页保留：id 从勾选表取，名称从当前数据源集合解析；不能用“当前页”反推 id。
  const checkedIds = Object.keys(checked).filter((id) => checked[id]);
  const allChecked =
    pageItems.length > 0 && pageItems.every((s) => checked[s.id]);
  function toggleAll() {
    setChecked(
      allChecked
        ? {}
        : Object.fromEntries(pageItems.map((s) => [s.id, true])),
    );
  }
  /**
   * Deletes one or many datasources, then drops every local view that keyed on them:
   * the test chips, the session-scoped SSH endpoints and the workspace-wide picker.
   * The backend refuses a datasource still bound to an in-flight task; that error
   * surfaces through `act` and the list stays untouched.
   */
  function removeSources(ids: string[]) {
    void act(async () => {
      if (ids.length === 1)
        await request(`/datasources/${ids[0]}`, "DELETE");
      else await request("/datasources/batch-delete", "POST", { ids });
      setChecked({});
      setConfirming("");
      setBatchConfirmOpen(false);
      setTestStatus((prev) => {
        const next = { ...prev };
        for (const id of ids) delete next[id];
        return next;
      });
      setServerMetrics((prev) => {
        const next = { ...prev };
        for (const id of ids) delete next[id];
        return next;
      });
      if (ids.includes(selected)) pick("");
      await refresh();
      setNotice(
        ids.length === 1 ? "数据源已删除" : `已删除 ${ids.length} 个数据源`,
      );
    });
  }
  function existingEndpointOf(candidate: typeof draft) {
    const key = endpointKey(candidate);
    // The row being edited already owns its own endpoint; it is not a duplicate.
    return sources.find(
      (source) => source.id !== editing?.id && endpointKey(source) === key,
    );
  }
  function openCreate() {
    editingIdRef.current = "";
    setEditing(undefined);
    setDraft(emptySource);
    setSsh(emptySsh);
    setSaveAlert(undefined);
    setSourceFormOpen(true);
  }
  /**
   * Prefills the form from the list row. The stored password is fetched separately and echoed into
   * the masked input, so saving an untouched form keeps the credential the operator can see.
   */
  function openEdit(source: Datasource) {
    editingIdRef.current = source.id;
    setEditing({ id: source.id, revision: source.revision });
    setDraft({
      name: source.name,
      type: source.type,
      host: source.host,
      port: source.port,
      databaseName: source.databaseName,
      username: source.username,
      password: "",
      environment: source.environment,
      readOnly: false,
    });
    // SSH config now lives on the server. The returned password is decrypted for this form only, so
    // the field echoes dots and the eye toggle can reveal it; leaving it untouched keeps the value.
    setSsh(emptySsh);
    void request<{ password?: string }>(`/datasources/${source.id}/credential`)
      .then((credential) => {
        if (editingIdRef.current !== source.id) return;
        if (!credential?.password) return;
        // Only fill the echoed value while the operator has not typed a replacement yet.
        setDraft((prev) =>
          prev.password ? prev : { ...prev, password: credential.password ?? "" },
        );
      })
      .catch(() => {
        /* The form still opens; a blank password means "keep the stored credential". */
      });
    void request<{
      host?: string;
      port?: number;
      user?: string;
      password?: string;
      enabled?: boolean;
      configured?: boolean;
    }>(`/datasources/${source.id}/ssh?reveal=true`)
      .then((cfg) => {
        if (editingIdRef.current !== source.id) return;
        if (cfg?.configured) {
          setSsh({
            collect: Boolean(cfg.enabled),
            host: cfg.host ?? "",
            port: cfg.port ?? 22,
            user: cfg.user ?? "",
            password: cfg.password ?? "",
          });
        } else {
          const metrics = serverMetrics[source.id];
          setSsh(metrics ? { collect: true, ...metrics } : emptySsh);
        }
      })
      .catch(() => {
        if (editingIdRef.current !== source.id) return;
        const metrics = serverMetrics[source.id];
        setSsh(metrics ? { collect: true, ...metrics } : emptySsh);
      });
    setSaveAlert(undefined);
    setSourceFormOpen(true);
  }
  function clearTestStatus(id: string) {
    // The edited connection is unverified again: an earlier "已连接" no longer
    // describes the configuration the operator is looking at.
    setTestStatus((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }
  /**
   * A dot plus a word, not another chip: the environment column already owns
   * pill-shaped badges, and two pill columns side by side read as noise.
   */
  function statusBadge(id: string) {
    const status = testStatus[id];
    const tone = status ?? "idle";
    const label =
      status === "ok" ? "已连接" : status === "fail" ? "连接失败" : "未验证";
    return (
      <span className={`ds-status ${tone}`}>
        <i aria-hidden="true" />
        {label}
      </span>
    );
  }
  const pages = Math.max(1, Math.ceil(total / pageSize));
  function clearSearch() {
    setKeyword("");
    setPage(0);
  }
  return (
    <>
      <div className="ds-page">
        <div className="section-head">
          <h2>数据源管理</h2>
          <div className="actions">
            <button
              onClick={() =>
                setView(view === "drivers" ? "connections" : "drivers")
              }
            >
              {view === "drivers" ? "返回连接列表" : "驱动管理"}
            </button>
            <button className="primary" onClick={openCreate}>
              ＋ 新增数据源
            </button>
          </div>
        </div>
        {view === "connections" ? (
          <article className="ds-card fill">
            <div className="ds-card-head">
              <div className="ds-card-title">
                <h3>数据库连接</h3>
              </div>
              <div className="ds-card-tools">
                <label className="ds-search">
                  <svg
                    viewBox="0 0 16 16"
                    width="13"
                    height="13"
                    aria-hidden="true"
                  >
                    <circle
                      cx="7"
                      cy="7"
                      r="4.3"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.4"
                    />
                    <path
                      d="m10.3 10.3 3 3"
                      stroke="currentColor"
                      strokeWidth="1.4"
                      strokeLinecap="round"
                    />
                  </svg>
                  <input
                    type="text"
                    aria-label="检索数据源"
                    placeholder="搜索名称、主机或数据库"
                    value={keyword}
                    onChange={(e) => {
                      setKeyword(e.target.value);
                      // 筛选条件变化时必须回到第 0 页（18 节）。
                      setPage(0);
                    }}
                  />
                  {keyword && (
                    <button
                      type="button"
                      className="ds-search-clear"
                      aria-label="清空检索"
                      onClick={clearSearch}
                    >
                      ×
                    </button>
                  )}
                </label>
                <button
                  type="button"
                  className="ds-icon-btn"
                  aria-label="刷新列表"
                  title="刷新列表"
                  disabled={busy}
                  onClick={() => setReloadKey((value) => value + 1)}
                >
                  <svg
                    viewBox="0 0 16 16"
                    width="14"
                    height="14"
                    aria-hidden="true"
                    className={listLoading ? "ds-spin" : undefined}
                  >
                    <path
                      d="M13.2 8a5.2 5.2 0 1 1-1.6-3.7M13.6 2.6v2.9h-2.9"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </button>
              </div>
            </div>
            {checkedIds.length > 0 && (
              <div className="ds-bulk" role="status">
                <strong>已选 {checkedIds.length} 项</strong>
                <button className="mini-link" onClick={() => setChecked({})}>
                  取消选择
                </button>
                <div className="grow" />
                <button
                  className="mini-link negative"
                  disabled={busy}
                  onClick={() => setBatchConfirmOpen(true)}
                >
                  批量删除（{checkedIds.length}）
                </button>
              </div>
            )}
            {listError ? (
              <div className="ds-alert" role="alert">
                <span>数据源列表读取失败：{listError}</span>
                <button
                  className="mini-link"
                  onClick={() => setReloadKey((value) => value + 1)}
                >
                  重试
                </button>
              </div>
            ) : pageItems.length ? (
              <div className="hgdb-scroll ds-table-wrap">
                <table className="ds-table">
                  <colgroup>
                    <col style={{ width: 34 }} />
                    <col style={{ width: 150 }} />
                    <col style={{ width: 100 }} />
                    <col style={{ width: 60 }} />
                    <col style={{ width: 140 }} />
                    <col style={{ width: 72 }} />
                    <col style={{ width: 130 }} />
                    <col style={{ width: 120 }} />
                  </colgroup>
                  <thead>
                    <tr>
                      <th className="col-check">
                        <input
                          type="checkbox"
                          aria-label="全选本页"
                          checked={allChecked}
                          onChange={toggleAll}
                        />
                      </th>
                      <th>名称</th>
                      <th>类型</th>
                      <th>环境</th>
                      <th>主机 / 数据库</th>
                      <th title="连接状态仅代表本次会话内的测试结果">状态</th>
                      <th>监控 / 巡检</th>
                      <th className="ds-actions-col">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pageItems.map((source) => (
                      <tr
                        key={source.id}
                        className={checked[source.id] ? "sel" : undefined}
                      >
                        <td className="col-check">
                          <input
                            type="checkbox"
                            aria-label={`选择 ${source.name}`}
                            checked={Boolean(checked[source.id])}
                            onChange={() =>
                              setChecked((prev) => ({
                                ...prev,
                                [source.id]: !prev[source.id],
                              }))
                            }
                          />
                        </td>
                        <td>
                          <span className="ds-name" title={source.name}>
                            {source.name}
                          </span>
                        </td>
                        <td>
                          <span
                            className={`ds-type ${
                              TYPE_META[source.type]?.tone ?? "neutral"
                            }`}
                          >
                            <span className="ds-type-dot" aria-hidden="true" />
                            {typeLabel(source.type)}
                          </span>
                        </td>
                        <td>
                          <span
                            className={`chip ${
                              ENV_BADGE[source.environment]?.[1] ?? "neutral"
                            }`}
                          >
                            {ENV_BADGE[source.environment]?.[0] ??
                              source.environment}
                          </span>
                        </td>
                        <td>
                          <div className="ds-endpoint">
                            <span
                              className="ds-host"
                              title="IP 已脱敏；完整地址在编辑页可见"
                            >
                              {maskHost(source.host)}:{source.port}
                            </span>
                            <span className="ds-db" title={source.databaseName}>
                              {source.databaseName}
                            </span>
                          </div>
                        </td>
                        <td>{statusBadge(source.id)}</td>
                        <td>
                          {supportsGovernance(source.type) ? (
                            <div className="ds-switches">
                              <span className="ds-toggle">
                                监控
                                <button
                                  className={`toggle ${
                                    monitorOn[source.id] ? "on" : ""
                                  }`}
                                  aria-label={`开启监控 ${source.name}`}
                                  aria-pressed={Boolean(monitorOn[source.id])}
                                  onClick={() =>
                                    // Governance is persisted, so the state survives
                                    // a reload and matches what the collector reads.
                                    void setGovernance(source.id, {
                                      monitorEnabled: !monitorOn[source.id],
                                      inspectionEnabled: Boolean(
                                        inspectionOn[source.id],
                                      ),
                                    })
                                  }
                                />
                              </span>
                              <span className="ds-toggle">
                                巡检
                                <button
                                  className={`toggle ${
                                    inspectionOn[source.id] ? "on" : ""
                                  }`}
                                  aria-label={`开启巡检 ${source.name}`}
                                  aria-pressed={Boolean(
                                    inspectionOn[source.id],
                                  )}
                                  onClick={() => {
                                    const next = !inspectionOn[source.id];
                                    void setGovernance(source.id, {
                                      monitorEnabled: Boolean(monitorOn[source.id]),
                                      inspectionEnabled: next,
                                    });
                                    if (next) {
                                      pick(source.id);
                                      setTab("巡检");
                                    }
                                  }}
                                />
                              </span>
                            </div>
                          ) : (
                            <span className="ds-na" title="该数据库不支持治理开关">
                              —
                            </span>
                          )}
                        </td>
                        <td className="ds-actions">
                          {confirming === source.id ? (
                            <span className="ds-row-actions">
                              <button
                                className="mini-link negative"
                                disabled={busy}
                                onClick={() => removeSources([source.id])}
                              >
                                确认删除
                              </button>
                              <button
                                className="mini-link"
                                disabled={busy}
                                onClick={() => setConfirming("")}
                              >
                                取消
                              </button>
                            </span>
                          ) : (
                            <span className="ds-row-actions">
                              <button
                                className="mini-link"
                                disabled={busy}
                                onClick={() =>
                                  void act(async () => {
                                    try {
                                      await request(
                                        `/datasources/${source.id}/test`,
                                        "POST",
                                        {},
                                      );
                                      setTestStatus((prev) => ({
                                        ...prev,
                                        [source.id]: "ok",
                                      }));
                                      setNotice(
                                        `数据源 ${source.name} 连接测试成功`,
                                      );
                                    } catch (reason) {
                                      setTestStatus((prev) => ({
                                        ...prev,
                                        [source.id]: "fail",
                                      }));
                                      throw reason;
                                    }
                                  })
                                }
                              >
                                测试
                              </button>
                              <span className="ds-sep" aria-hidden="true" />
                              <button
                                className="mini-link"
                                disabled={busy}
                                onClick={() => openEdit(source)}
                              >
                                编辑
                              </button>
                              <span className="ds-sep" aria-hidden="true" />
                              <button
                                className="mini-link negative"
                                disabled={busy}
                                onClick={() => setConfirming(source.id)}
                              >
                                删除
                              </button>
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="ds-empty">
                <span className="ds-empty-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="22" height="22">
                    <ellipse
                      cx="12"
                      cy="6"
                      rx="7"
                      ry="3"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                    />
                    <path
                      d="M5 6v6c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                    />
                  </svg>
                </span>
                <strong>
                  {keyword.trim() ? "没有匹配的数据源" : "尚未配置数据源"}
                </strong>
                <span>
                  {keyword.trim()
                    ? "换个名称、主机或数据库再试"
                    : "添加连接后即可监控、巡检与同步"}
                </span>
                {keyword.trim() ? (
                  <button className="btn sm" onClick={clearSearch}>
                    清空检索
                  </button>
                ) : (
                  <button onClick={openCreate}>＋ 新增数据源</button>
                )}
              </div>
            )}
            {(total > 0 || keyword.trim()) && !listError && (
              <div className="ds-pager">
                <span className="ds-total">共 {total} 条</span>
                <span className="ds-page-meta">
                  第 {page + 1} / {pages} 页
                </span>
                <div className="grow" />
                <label className="ds-size">
                  每页
                  <select
                    aria-label="每页条数"
                    value={pageSize}
                    onChange={(e) => {
                      setPageSize(Number(e.target.value));
                      setPage(0);
                    }}
                  >
                    {[10, 20, 50].map((size) => (
                      <option key={size} value={size}>
                        {size}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="ds-nav">
                  <button
                    className="ds-page-btn"
                    disabled={busy || page === 0}
                    onClick={() => setPage((value) => Math.max(0, value - 1))}
                  >
                    上一页
                  </button>
                  <button
                    className="ds-page-btn"
                    disabled={busy || page + 1 >= pages || total === 0}
                    onClick={() => setPage((value) => value + 1)}
                  >
                    下一页
                  </button>
                </div>
              </div>
            )}
          </article>
        ) : (
          <article className="ds-card">
            <div className="ds-card-head">
              <div className="ds-card-title">
                <h3>JDBC 驱动</h3>
              </div>
            </div>
            {drivers.length ? (
              <div className="hgdb-scroll ds-table-wrap">
                <table className="ds-table ds-drivers">
                  <colgroup>
                    <col />
                    <col style={{ width: 160 }} />
                    <col style={{ width: 120 }} />
                  </colgroup>
                  <thead>
                    <tr>
                      <th>数据库</th>
                      <th>驱动版本</th>
                      <th>装载状态</th>
                    </tr>
                  </thead>
                  <tbody>
                    {drivers.map((row, index) => {
                      const status =
                        DRIVER_STATUS[String(row.status)] ??
                        [String(row.status ?? "—"), "idle"];
                      const version =
                        row.version && row.version !== "UNKNOWN"
                          ? String(row.version)
                          : "—";
                      return (
                        <tr key={String(row.database ?? index)}>
                          <td>
                            <span className="ds-name">
                              {typeLabel(String(row.database ?? ""))}
                            </span>
                          </td>
                          <td>
                            <span className="ds-mono">{version}</span>
                          </td>
                          <td>
                            <span className={`ds-status ${status[1]}`}>
                              <i aria-hidden="true" />
                              {status[0]}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="ds-empty">
                <strong>尚未装载驱动</strong>
                <span>启动本地服务后读取驱动状态</span>
              </div>
            )}
            <div className="notice">
              HGDB 使用厂商 JDBC 驱动；Oracle / SQL Server 驱动需用户按授权自行安装，
              生产版必须校验来源、SHA-256 与许可证。
            </div>
          </article>
        )}
      </div>
      {sourceFormOpen && (
        <div
          className="modal-wrap open"
          onClick={(e) => {
            if (e.target === e.currentTarget) setSourceFormOpen(false);
          }}
        >
          <section
            className="modal wide ds-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="hgdb-source-form-title"
            onKeyDown={(e) => {
              if (e.key === "Escape") setSourceFormOpen(false);
            }}
          >
            <div className="modal-head">
              <h2 id="hgdb-source-form-title">
                {editing ? "编辑数据源" : "新增数据源"}
              </h2>
              <button
                aria-label="关闭数据源表单"
                onClick={() => setSourceFormOpen(false)}
              >
                关闭
              </button>
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const clash = existingEndpointOf(draft);
                if (clash) {
                  setSaveAlert({
                    kind: "DUPLICATE",
                    message:
                      `同一主机与数据库不能重复添加：数据源「${clash.name}」已占用 ` +
                      `${clash.host}:${clash.port}/${clash.databaseName}。`,
                  });
                  return;
                }
                void act(async () => {
                  let saved: Row;
                  try {
                    saved = editing
                      ? await request<Row>(
                          `/datasources/${editing.id}`,
                          "PUT",
                          // The revision is the version this form was opened at;
                          // the service refuses the write once it is stale.
                          { ...draft, revision: editing.revision },
                        )
                      : await request<Row>("/datasources", "POST", draft);
                  } catch (reason) {
                    // The service also rejects a concurrent submit from another
                    // window, so its verdict is surfaced the same way.
                    if (
                      reason instanceof ApiError &&
                      reason.code === "DATASOURCE_ALREADY_EXISTS"
                    ) {
                      setSaveAlert({ kind: "DUPLICATE", message: reason.message });
                      return;
                    }
                    if (
                      reason instanceof ApiError &&
                      reason.code === "DATASOURCE_STALE"
                    ) {
                      setSaveAlert({ kind: "STALE", message: reason.message });
                      return;
                    }
                    throw reason;
                  }
                  const savedId =
                    typeof saved?.id === "string" ? saved.id : editing?.id;
                  // Persist the SSH credentials server-side so host metrics survive a page reload
                  // and the sampler (not the browser) can open the SSH channel. A blank password
                  // on edit means "keep the stored one"; the service handles that.
                  if (savedId) {
                    if (ssh.collect) {
                      await request(
                        `/datasources/${savedId}/ssh`,
                        "PUT",
                        {
                          host: ssh.host,
                          port: ssh.port,
                          user: ssh.user,
                          password: ssh.password,
                          enabled: true,
                        },
                      );
                      setServerMetrics((prev) => ({
                        ...prev,
                        [savedId]: {
                          host: ssh.host,
                          port: ssh.port,
                          user: ssh.user,
                          password: ssh.password,
                        },
                      }));
                    } else {
                      await request(`/datasources/${savedId}/ssh`, "DELETE");
                      setServerMetrics((prev) => {
                        const next = { ...prev };
                        delete next[savedId];
                        return next;
                      });
                    }
                  }
                  const wasEditing = Boolean(editing);
                  if (savedId) clearTestStatus(savedId);
                  setDraft(emptySource);
                  setSsh(emptySsh);
                  setEditing(undefined);
                  setSourceFormOpen(false);
                  await refresh();
                  setNotice(
                    wasEditing
                      ? "数据源已更新，请重新执行连接测试"
                      : "数据源已保存，请执行连接测试",
                  );
                });
              }}
            >
              <div className="ds-form-scroll">
                <fieldset disabled={busy}>
                <div className="hgdb-form ds-form">
                  <div className="ds-form-head">
                    <span className="ds-form-title">连接信息</span>
                  </div>
                  <label>
                    名称
                    <input
                      required
                      autoFocus
                      value={draft.name}
                      onChange={(e) =>
                        setDraft({ ...draft, name: e.target.value })
                      }
                    />
                  </label>
                  <label>
                    数据库
                    <select
                      value={draft.type}
                      onChange={(e) => {
                        const type = e.target.value;
                        setDraft({
                          ...draft,
                          type,
                          port:
                            type === "MYSQL"
                              ? 3306
                              : type === "ORACLE"
                                ? 1521
                                : type === "SQLSERVER"
                                  ? 1433
                                  : type === "HGDB"
                                    ? 5866
                                    : 5432,
                        });
                        if (type !== "POSTGRESQL" && type !== "HGDB") {
                          setSsh({ ...ssh, collect: false });
                        }
                      }}
                    >
                      {[
                        "POSTGRESQL",
                        "HGDB",
                        "MYSQL",
                        "ORACLE",
                        "SQLSERVER",
                      ].map((type) => (
                        <option key={type}>{type}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    主机
                    <input
                      required
                      value={draft.host}
                      onChange={(e) =>
                        setDraft({ ...draft, host: e.target.value })
                      }
                    />
                  </label>
                  <label>
                    端口
                    <input
                      type="number"
                      required
                      min="1"
                      max="65535"
                      value={draft.port}
                      onChange={(e) =>
                        setDraft({ ...draft, port: Number(e.target.value) })
                      }
                    />
                  </label>
                  <label>
                    {draft.type === "ORACLE" ? "服务名 / SID" : "数据库 / 服务名"}
                    <input
                      required
                      value={draft.databaseName}
                      onChange={(e) =>
                        setDraft({ ...draft, databaseName: e.target.value })
                      }
                    />
                  </label>
                  <label>
                    账号
                    <input
                      required
                      autoComplete="off"
                      value={draft.username}
                      onChange={(e) =>
                        setDraft({ ...draft, username: e.target.value })
                      }
                    />
                  </label>
                  <PasswordField
                    label="密码"
                    placeholder={editing ? "点眼睛查看已保存的密码" : undefined}
                    value={draft.password ?? ""}
                    onChange={(v) => setDraft({ ...draft, password: v })}
                  />
                  <label>
                    环境
                    <select
                      value={draft.environment}
                      onChange={(e) =>
                        setDraft({ ...draft, environment: e.target.value })
                      }
                    >
                      {["TEST", "DEVELOPMENT", "PRODUCTION"].map((env) => (
                        <option key={env}>{env}</option>
                      ))}
                    </select>
                  </label>
                  {supportsGovernance(draft.type) && (
                    <>
                      <label className="hgdb-check">
                        <input
                          type="checkbox"
                          checked={ssh.collect}
                          onChange={(e) =>
                            setSsh({
                              ...ssh,
                              collect: e.target.checked,
                              host:
                                e.target.checked && !ssh.host
                                  ? draft.host
                                  : ssh.host,
                            })
                          }
                        />
                        <span>是否采集服务器指标</span>
                      </label>
                      {ssh.collect && (
                        <div className="ssh-box">
                          <div className="ssh-box-head">
                            <p className="ssh-box-title">SSH 连接配置</p>
                            <div className="test-row">
                              <button
                                type="button"
                                disabled={sshTesting}
                                onClick={testSshConnection}
                              >
                                {sshTesting ? "测试中…" : "测试 SSH 连接"}
                              </button>
                              {testChip(sshTest)}
                            </div>
                          </div>
                          <label>
                            SSH 主机
                            <input
                              required
                              value={ssh.host}
                              onChange={(e) =>
                                setSsh({ ...ssh, host: e.target.value })
                              }
                            />
                          </label>
                          <label>
                            SSH 端口
                            <input
                              required
                              type="number"
                              min={1}
                              max={65535}
                              value={ssh.port}
                              onChange={(e) =>
                                setSsh({
                                  ...ssh,
                                  port: Number(e.target.value),
                                })
                              }
                            />
                          </label>
                          <label>
                            SSH 用户名
                            <input
                              required
                              value={ssh.user}
                              onChange={(e) =>
                                setSsh({ ...ssh, user: e.target.value })
                              }
                            />
                          </label>
                          <PasswordField
                            label="SSH 密码"
                            value={ssh.password}
                            onChange={(v) => setSsh({ ...ssh, password: v })}
                          />
                        </div>
                      )}
                    </>
                  )}
                </div>
                </fieldset>
              </div>
              <div className="hgdb-form-foot">
                <div className="test-row ds-foot-tests">
                  {testChip(dbTest)}
                  <button
                    type="button"
                    disabled={dbTesting}
                    onClick={testDatabaseConnection}
                  >
                    {dbTesting ? "测试中…" : "测试连接"}
                  </button>
                </div>
                <button className="primary" type="submit">
                  {editing ? "保存修改" : "保存数据源"}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}
      {batchConfirmOpen && (
        <div
          className="modal-wrap open"
          onClick={(e) => {
            if (e.target === e.currentTarget) setBatchConfirmOpen(false);
          }}
        >
          <section
            className="modal"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="hgdb-source-batch-delete-title"
            onKeyDown={(e) => {
              if (e.key === "Escape") setBatchConfirmOpen(false);
            }}
          >
            <div className="modal-head">
              <h2 id="hgdb-source-batch-delete-title">
                批量删除数据源（{checkedIds.length}）
              </h2>
              <button
                aria-label="关闭批量删除确认"
                onClick={() => setBatchConfirmOpen(false)}
              >
                关闭
              </button>
            </div>
            <p className="hgdb-muted">
              以下数据源将被删除；被未完成改写 /
              同步任务引用的数据源会被拒绝。已纳入监控或巡检的实例会同时移出纳管范围。
            </p>
            <ul>
              {sources
                .filter((s) => checked[s.id])
                .map((s) => (
                  <li key={s.id}>
                    {s.name} · {s.type} · {maskHost(s.host)}:{s.port}/{s.databaseName}
                  </li>
                ))}
            </ul>
            <div className="modal-foot">
              <button
                className="negative"
                disabled={busy || checkedIds.length === 0}
                onClick={() => removeSources(checkedIds)}
              >
                确认删除
              </button>
              <button disabled={busy} onClick={() => setBatchConfirmOpen(false)}>
                取消
              </button>
            </div>
          </section>
        </div>
      )}
      {saveAlert && (
        <div
          className="modal-wrap open"
          onClick={(e) => {
            if (e.target === e.currentTarget) setSaveAlert(undefined);
          }}
        >
          <section
            className="modal"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="hgdb-source-save-alert-title"
            aria-describedby="hgdb-source-save-alert-body"
            onKeyDown={(e) => {
              if (e.key === "Escape") setSaveAlert(undefined);
            }}
          >
            <div className="modal-head">
              <h2 id="hgdb-source-save-alert-title">
                {saveAlert.kind === "DUPLICATE"
                  ? "数据源重复"
                  : "数据源已被修改"}
              </h2>
              <button
                aria-label="关闭保存失败提示"
                onClick={() => setSaveAlert(undefined)}
              >
                关闭
              </button>
            </div>
            <p
              id="hgdb-source-save-alert-body"
              role="alert"
              className="hgdb-banner error"
            >
              {saveAlert.message}
            </p>
            <p className="hgdb-muted">
              {saveAlert.kind === "DUPLICATE"
                ? "请修改主机、端口或数据库名后重试；如需复用该库，请在列表中直接使用已存在的数据源。"
                : "该数据源在你打开表单之后被改动过。请刷新后在列表中重新打开编辑，避免覆盖他人的修改。"}
            </p>
            <div className="modal-foot">
              <button
                className="primary"
                onClick={() => setSaveAlert(undefined)}
              >
                我知道了
              </button>
            </div>
          </section>
        </div>
      )}
    </>
  );
}
