import React, { useEffect, useState } from "react";
import { request, requestKey, type Plan, type Revision, type Row } from "../api.ts";
import type { WorkspaceState } from "../useWorkspace.tsx";
import { exportRevisions } from "./RewriteExport.ts";
import { objectTypeLabel } from "../objectTypes.ts";
import { RewriteTaskList } from "./RewriteTaskList.tsx";
import { SqlCodeBlock } from "./SqlCodeBlock.tsx";

interface ObjectRow {
  schema: string;
  name: string;
  type: string;
}
/** Page of source objects plus the totals a "select all" needs. */
interface ObjectPage {
  items: ObjectRow[];
  total: number;
  typeCounts: Record<string, number>;
}
/**
 * 「全选」的返回：当前筛选范围内的全部对象。
 *
 * <p>`limit` 由服务端给出（单次批量改写的对象上限），前端不写死数字——提示文案里的阈值
 * 一旦和后端校验分成两处维护，迟早出现"界面说最多 20、接口其实收 2000"的错位。
 */
interface ObjectSelection {
  items: ObjectRow[];
  total: number;
  limit: number;
}
/** 对象详情按点击懒加载；失败由 ddlStatus 表达，不用空 DDL 冒充成功。 */
interface ObjectDetail {
  name: string;
  schema: string;
  type: string;
  columns: { name: string; type: string; size: number; nullable: boolean }[];
  approxRows: number | null;
  approxBytes: number | null;
  ddl: string | null;
  ddlStatus: "OK" | "NO_PERMISSION" | "UNSUPPORTED" | "FAILED" | "NOT_COLLECTED";
  ddlError: string | null;
}
const DDL_STATE: Record<string, string> = {
  OK: "已采集",
  NO_PERMISSION: "无导出权限",
  UNSUPPORTED: "不支持",
  FAILED: "采集失败",
  NOT_COLLECTED: "未采集",
};
function formatBytes(value: number | null): string {
  if (value == null) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let n = value;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${i === 0 ? n : n.toFixed(1)} ${units[i]}`;
}
const targetNames: Record<string, string> = {
  MYSQL: "MySQL",
  ORACLE: "Oracle",
  SQLSERVER: "SQL Server",
  POSTGRESQL: "PostgreSQL",
};

/** 改写状态的中文标签，用于「上次改写」列。 */
const REWRITE_STATE: Record<string, string> = {
  OK: "成功",
  REVIEW: "需审查",
  FAILED: "失败",
  PENDING: "待执行",
  RUNNING: "改写中",
};

/** 数据源类型的展示名；HGDB 对前端而言就是 PostgreSQL 方言。 */
function dialectName(type?: string) {
  if (!type) return "—";
  const key = type.toUpperCase();
  // The source select is read-only, but it must use the same display names as the target select
  // instead of leaking the stored enum (POSTGRESQL vs PostgreSQL).
  return key === "HGDB" ? "PostgreSQL" : (targetNames[key] ?? type);
}

const defaults: Record<string, string> = {
  MYSQL: "8.4",
  ORACLE: "19",
  SQLSERVER: "16",
  POSTGRESQL: "16",
};

export function DatabaseBatchPanel({
  state,
  onOpen,
}: {
  state: WorkspaceState;
  onOpen: () => void;
}) {
  const { act, busy, sources } = state;
  const [datasource, setDatasource] = useState("");
  const [schemas, setSchemas] = useState<string[]>([]);
  const [schema, setSchema] = useState("");
  const [objects, setObjects] = useState<ObjectRow[]>([]);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(10);
  const [query, setQuery] = useState("");
  const [typeFilter, setTypeFilter] = useState("");
  const [total, setTotal] = useState(0);
  const [typeCounts, setTypeCounts] = useState<Record<string, number>>({});
  /** objectName -> 最近一次改写状态，用于「上次改写」列。 */
  const [lastRewrite, setLastRewrite] = useState<Record<string, string>>({});
  /**
   * 表格当前显示的内容对应的筛选条件。
   *
   * <p>搜索框里的文字要先回车/失焦才生效，若翻页与「全选」直接读输入框，就会出现
   * "表格显示的是 A 范围、全选选的是 B 范围"。所以两者都沿用这里记录的条件。
   */
  const [applied, setApplied] = useState({ keyword: "", type: "" });
  /**
   * 选中对象保存整行（schema/name/type）：创建任务的载荷直接来自这里，
   * 只存名字会让翻页后留在选择里的对象在提交时被丢弃。
   */
  const [pickedRows, setPickedRows] = useState<ObjectRow[]>([]);
  /** 创建后让任务列表回到第一页并重新读取；否则新任务要手动刷新才可见。 */
  const [refreshToken, setRefreshToken] = useState(0);
  /** 详情弹窗的目标与数据；切换数据源/模式时关闭，避免显示上一范围的对象。 */
  const [detailTarget, setDetailTarget] = useState<ObjectRow | null>(null);
  const [detail, setDetail] = useState<ObjectDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [taskName, setTaskName] = useState("");
  const [threads, setThreads] = useState(4);
  const chosenSource = sources.find((ds) => ds.id === datasource);

  /** 选择去重以 schema.name 为键；同页重复勾选与跨页重选都归一到一行。 */
  function rowKey(o: ObjectRow) {
    return `${o.schema}.${o.name}`;
  }
  function mergeRows(prev: ObjectRow[], next: ObjectRow[]) {
    const seen = new Set(prev.map(rowKey));
    return [...prev, ...next.filter((o) => !seen.has(rowKey(o)))];
  }

  /**
   * Loads one page from the server.
   *
   * <p>Keyword and type travel to the backend instead of being applied here: filtering a single
   * page in the browser would hide matches that live on later pages, and "select all" would then
   * silently mean "select all of page 1".
   */
  async function loadObjects(
    id: string,
    next: number,
    schemaName: string,
    opts?: { keyword?: string; type?: string; size?: number },
  ) {
    if (!id || !schemaName) {
      setObjects([]);
      setTotal(0);
      setTypeCounts({});
      return;
    }
    const size = opts?.size ?? pageSize;
    const params = new URLSearchParams({
      schema: schemaName,
      page: String(next),
      pageSize: String(size),
    });
    const keyword = opts?.keyword ?? query;
    const type = opts?.type ?? typeFilter;
    if (keyword.trim()) params.set("keyword", keyword.trim());
    if (type) params.set("type", type);
    const data = await request<ObjectPage>(
      `/datasources/${encodeURIComponent(id)}/objects?${params.toString()}`,
    );
    setObjects(data.items ?? []);
    setTotal(data.total ?? 0);
    setTypeCounts(data.typeCounts ?? {});
    setPage(next);
    setApplied({ keyword, type });
    // 「上次改写」按当前页对象批量查询，避免每个对象一次请求。
    const names = (data.items ?? []).map((o) => o.name);
    if (names.length) {
      try {
        setLastRewrite(await request<Record<string, string>>("/rewrite/objects/last-rewrite", "POST", names));
      } catch {
        // 查询失败只影响这一列的展示，不应让整个对象清单报错。
        setLastRewrite({});
      }
    } else setLastRewrite({});
  }
  async function pickSource(id: string) {
    closeDetail();
    setDatasource(id);
    setSchema("");
    setObjects([]);
    setPickedRows([]);
    const ds = sources.find((x) => x.id === id);
    if (!ds) return;
    await act(async () => {
      const list = await request<string[]>(
        `/datasources/${encodeURIComponent(id)}/schemas`,
      );
      setSchemas(list);
      // 服务端返回的 schema 列表已剔除内置方案（sys/pg_catalog/XDB 等），这里直接用。
      // 优先 public，其次列表首个；空的遗留 schema 不做默认选中。
      const initial = (list.includes("public") && "public") || list[0] || "";
      setSchema(initial);
      state.setDialect(ds.type === "HGDB" ? "POSTGRESQL" : ds.type);
      if (initial) await loadObjects(id, 0, initial);
    });
  }
  /**
   * 全选全部对象：选中的是「当前筛选范围内的全部对象」，不截断成本页或前 20 个。
   *
   * <p>走专用的全量接口而不是把 pageSize 调大：分页接口只接受 10/20/50，按 50 一页循环取
   * 114 个对象要问源库三遍、取几千个要问几十遍。只有当范围本身超过服务端上限时才会截断，
   * 且必须把"共 N 个、本次选 M 个"说清楚，不能让用户以为自己选全了。
   */
  async function selectAll() {
    const params = new URLSearchParams();
    if (schema) params.set("schema", schema);
    // 用 applied 而不是输入框：范围必须和表格此刻显示的一致。
    if (applied.keyword.trim()) params.set("keyword", applied.keyword.trim());
    if (applied.type) params.set("type", applied.type);
    const selection = await request<ObjectSelection>(
      `/datasources/${encodeURIComponent(datasource)}/objects/all?${params.toString()}`,
    );
    const rows = selection.items ?? [];
    setPickedRows(rows);
    const count = selection.total ?? rows.length;
    state.setNotice(
      count > rows.length
        ? `共 ${count} 个对象，单批最多 ${selection.limit} 个，已选前 ${rows.length} 个`
        : `已全选 ${rows.length} 个对象`,
    );
  }

  /** 选中当前页：只勾选表格里这一页的对象，已有选择保留，跨页可累加。
   *  反馈由底部「已选 N 个对象」即时给出，不额外弹窗打断操作。 */
  function selectCurrentPage() {
    setPickedRows((prev) => mergeRows(prev, objects));
  }

  /** 创建任务：只落库为 PENDING，不连源库；执行是独立的一步。 */
  async function createTask() {
    await request<{ id: string }>(
      "/rewrite/tasks/database",
      "POST",
      {
        datasourceId: datasource,
        schema,
        sourceVersion: state.sourceVersion,
        objects: pickedRows.map((o) => ({ type: o.type, name: o.name })),
        targetDialect: state.targetDialect,
        targetVersion: state.targetVersion,
        targetSchema: state.targetSchema,
        name: taskName.trim() || null,
        threads,
      },
      requestKey(),
    );
    setPickedRows([]);
    setTaskName("");
    setRefreshToken((n) => n + 1);
    state.setNotice("任务已创建");
  }

  /** 详情按需拉取：点开才连源库取 DDL，避免打开页面就抓全表定义。 */
  async function openDetail(o: ObjectRow) {
    setDetailTarget(o);
    setDetail(null);
    setDetailError("");
    setDetailLoading(true);
    try {
      const params = new URLSearchParams({ schema: o.schema, name: o.name, type: o.type });
      setDetail(
        await request<ObjectDetail>(
          `/datasources/${encodeURIComponent(datasource)}/object?${params.toString()}`,
        ),
      );
    } catch (e) {
      setDetailError(e instanceof Error ? e.message : "详情加载失败");
    } finally {
      setDetailLoading(false);
    }
  }

  function closeDetail() {
    setDetailTarget(null);
    setDetail(null);
    setDetailError("");
  }

  useEffect(() => {
    if (!detailTarget) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeDetail();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [detailTarget]);

  // No client-side filtering: the server already applied keyword and type, and re-filtering here
  // would hide rows the server deliberately returned (for example a keyword that matches the
  // schema prefix but not the bare name).
  const visible = objects;
  const selectable = objects;
  // 按行键判断勾选态；同名对象在不同 schema 下互不影响。
  const pickedNames = new Set(pickedRows.map(rowKey));
  // 类型页签的计数是“当前关键字下、所有类型”的合计；total 带类型过滤，不能拿来做「全部 N」。
  const allTotal = Object.values(typeCounts).reduce((sum, n) => sum + n, 0) || total;
  // Results are read in the task list's report modal (改写报告 / 迁移报告). This panel only
  // creates and runs tasks, so it no longer renders an inline result table.
  return (
    <>
      {/* 改写范围：结构与 docs/rewrite/prototype-rewrite-redesign.html#s2 第一块面板一致 */}
      <article className="panel rw-batch">
        <header className="rw-batch-head">
          <div className="rw-batch-title">
            <h3>改写范围</h3>
            <p>选择源库对象，创建任务后先复核再执行</p>
          </div>
          <span className="rw-batch-meta">
            {datasource
              ? `${chosenSource?.name ?? "已选数据源"} · ${total} 个对象`
              : "先选择数据源"}
          </span>
        </header>

        <div className="rw-batch-body">
        <div className="scope">
          <label>
            原库类型
            {/* 选中数据源后由它决定，因此做成只读展示；未选时给出提示而不是一个空的禁用框 */}
            <input
              value={chosenSource ? dialectName(chosenSource.type) : ""}
              placeholder="随数据源"
              disabled={!chosenSource}
              readOnly
            />
          </label>
          <label>
            数据库
            <select
              aria-label="批量源数据源"
              value={datasource}
              disabled={busy}
              onChange={(e) => void pickSource(e.target.value)}
            >
              <option value="">请选择数据源</option>
              {sources.map((ds) => (
                <option value={ds.id} key={ds.id}>
                  {ds.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            模式
            <select
              aria-label="批量源 Schema"
              value={schema}
              disabled={busy || !datasource}
              onChange={(e) => {
                closeDetail();
                setSchema(e.target.value);
                setPickedRows([]);
                void act(() => loadObjects(datasource, 0, e.target.value));
              }}
            >
              <option value="">全部模式</option>
              {schemas.map((s) => (
                <option value={s} key={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>
          <label>
            目标库类型
            <select
              aria-label="批量目标方言"
              value={state.targetDialect}
              disabled={busy}
              onChange={(e) => {
                state.setTargetDialect(e.target.value);
                state.setTargetVersion(defaults[e.target.value]);
                state.setTargetSchema("");
              }}
            >
              {Object.entries(targetNames).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="divider" />

        {/* 对象类型页签 + 选择动作 + 服务端检索 */}
        <div className="rw-object-bar">
          <div className="types" role="group" aria-label="按对象类型筛选">
            <button
              aria-pressed={typeFilter === ""}
              disabled={busy || !datasource}
              onClick={() => {
                setTypeFilter("");
                void act(() => loadObjects(datasource, 0, schema, { type: "" }));
              }}
            >
              全部 <span className="n">{allTotal}</span>
            </button>
            {Object.entries(typeCounts).map(([kind, count]) => (
              <button
                key={kind}
                aria-pressed={typeFilter === kind}
                disabled={busy}
                onClick={() => {
                  setTypeFilter(kind);
                  void act(() => loadObjects(datasource, 0, schema, { type: kind }));
                }}
              >
                {objectTypeLabel(kind)} <span className="n">{count}</span>
              </button>
            ))}
          </div>
          <div className="rw-pick-actions">
            <button
              className="rw-pick"
              aria-label="选中当前页"
              disabled={busy || objects.length === 0}
              title="选中表格当前页的全部对象，可与翻页累加"
              onClick={selectCurrentPage}
            >
              选中当前页
            </button>
            <button
              className="rw-pick"
              aria-label="全选全部对象"
              disabled={busy || total === 0}
              title="按当前检索与类型条件选中全部对象"
              onClick={() => void act(selectAll)}
            >
              全选全部对象
            </button>
          </div>
          <div className="grow" />
          <div className="rw-search rw-object-search">
            <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
              <circle cx="7" cy="7" r="4.4" fill="none" stroke="currentColor" strokeWidth="1.4" />
              <path d="m10.4 10.4 3 3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            </svg>
            <input
              type="text"
              aria-label="搜索对象名"
              placeholder="搜索对象"
              value={query}
              disabled={busy || !datasource}
              // 服务端检索：按键逐字请求会把压力打到源库，故只在回车/失焦时触发
              onKeyDown={(e) => {
                if (e.key === "Enter") void act(() => loadObjects(datasource, 0, schema));
              }}
              onBlur={() => void act(() => loadObjects(datasource, 0, schema))}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        </div>

        {!datasource ? (
          <div className="rw-object-empty">
            <span className="rw-object-empty-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="18" height="18">
                <ellipse cx="12" cy="6" rx="7" ry="3" fill="none" stroke="currentColor" strokeWidth="1.5" />
                <path
                  d="M5 6v6c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                />
              </svg>
            </span>
            <strong>先选择一个数据源</strong>
            <span>加载库对象后，勾选需要改写的表或视图</span>
          </div>
        ) : (
          <>
            <div className="table-scroll rw-object-scroll">
              {/* 固定对象名以外的列宽：默认平均分配会把模式/类型推到最右侧，
                  与原型中它们紧贴对象名的排布不符。 */}
              <table className="rw-object-table" style={{ tableLayout: "fixed", width: "100%" }}>
                <thead>
                  <tr>
                    <th className="ckcol">
                      <input
                        type="checkbox"
                        className="ck"
                        aria-label="全选本页对象"
                        disabled={busy || selectable.length === 0}
                        checked={
                          selectable.length > 0 && selectable.every((o) => pickedNames.has(rowKey(o)))
                        }
                        onChange={(e) =>
                          setPickedRows(
                            e.target.checked
                              ? mergeRows(pickedRows, selectable)
                              : // 取消本页：只移除当前页的对象，跨页选择不受影响。
                                pickedRows.filter((p) => !selectable.some((o) => rowKey(o) === rowKey(p))),
                          )
                        }
                      />
                    </th>
                    <th>对象</th>
                    <th style={{ width: 120 }}>模式</th>
                    <th style={{ width: 90 }}>类型</th>
                    <th style={{ width: 100 }}>上次改写</th>
                    <th style={{ width: 56 }}>详情</th>
                  </tr>
                </thead>
                <tbody id="rwObjectRows">
                  {visible.map((o) => (
                    <tr key={`${o.schema}.${o.name}`} data-object-row={o.name}>
                      <td className="ckcol">
                        <input
                          type="checkbox"
                          className="ck"
                          aria-label={`选中${o.name}`}
                          disabled={busy}
                          checked={pickedNames.has(rowKey(o))}
                          onChange={(e) =>
                            setPickedRows(
                              e.target.checked ? mergeRows(pickedRows, [o]) : pickedRows.filter((p) => rowKey(p) !== rowKey(o)),
                            )
                          }
                        />
                      </td>
                      <td>
                        <span className="rw-object-name" title={o.name}>{o.name}</span>
                      </td>
                      <td className="rw-muted">{o.schema}</td>
                      <td>
                        <span className="rw-type" title={o.type}>{objectTypeLabel(o.type)}</span>
                      </td>
                      <td>
                        <span className={`rw-last ${(lastRewrite[o.name] ?? "").toLowerCase()}`}>
                          {REWRITE_STATE[lastRewrite[o.name]] ?? "未改写"}
                        </span>
                      </td>
                      <td>
                        <button
                          type="button"
                          className="rw-detail-open"
                          aria-label={`查看${o.name}详情`}
                          onClick={() => void openDetail(o)}
                        >
                          详情
                        </button>
                      </td>
                    </tr>
                  ))}
                  {!visible.length && (
                    <tr>
                      <td colSpan={6}>
                        <div className="rw-table-empty">
                          <strong>没有匹配的对象</strong>
                          <span>清空搜索或切换类型后再试</span>
                        </div>
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            {/* 分页独立成行：与创建操作混排会让"选完就建"的动线断开 */}
            <div className="pager-bar rw-object-pager">
              <span className="rw-page-meta">
                第 {page + 1} 页 · 共 {total} 个对象
              </span>
              <label className="inline-field">
                每页
                <select
                  aria-label="每页条数"
                  value={pageSize}
                  disabled={busy}
                  onChange={(e) => {
                    const size = Number(e.target.value);
                    setPageSize(size);
                    // 18 节：改变每页条数必须回到第 0 页，否则页码会跳到不存在的区间。
                    void act(() => loadObjects(datasource, 0, schema, { size }));
                  }}
                >
                  {[10, 20, 50].map((size) => (
                    <option key={size} value={size}>
                      {size}
                    </option>
                  ))}
                </select>
              </label>
              <div className="grow" />
              <button
                className="rw-btn rw-xs"
                disabled={busy || page === 0}
                onClick={() => void act(() => loadObjects(datasource, page - 1, schema, applied))}
              >
                上一页
              </button>
              <button
                className="rw-btn rw-xs"
                disabled={busy || (page + 1) * pageSize >= total || total === 0}
                onClick={() => void act(() => loadObjects(datasource, page + 1, schema, applied))}
              >
                下一页
              </button>
            </div>
          </>
        )}
        </div>

        <footer className="rw-batch-foot">
          <span className="rw-foot-note">
            已选 <b>{pickedRows.length}</b> 个对象
            {/* 对象多时按类型分阶段执行，耗时会明显变长；这是"慢"而不是"卡"，先说清楚。 */}
            {pickedRows.length > 100 && <em className="rw-foot-hint">按类型分阶段执行，耗时会随对象数增长</em>}
          </span>
          {pickedRows.length > 0 && (
            <button
              type="button"
              className="rw-pick rw-clear"
              aria-label="清空选择"
              disabled={busy}
              onClick={() => setPickedRows([])}
            >
              清空选择
            </button>
          )}
          <div className="grow" />
          <input
            type="text"
            className="rw-task-name-input"
            aria-label="任务名称"
            placeholder="任务名称（可留空）"
            value={taskName}
            disabled={busy}
            onChange={(e) => setTaskName(e.target.value)}
          />
          <label className="inline-field rw-threads">
            线程数
            <input
              aria-label="线程数"
              type="number"
              min={1}
              max={16}
              value={threads}
              disabled={busy}
              // 每个依赖阶段用这么多 worker；阶段之间仍然严格串行
              onChange={(e) => setThreads(Math.max(1, Math.min(16, Number(e.target.value) || 4)))}
            />
          </label>
          <button
            className="rw-btn rw-primary rw-create"
            aria-label="创建改写任务"
            disabled={busy || !datasource || !schema || pickedRows.length === 0}
            onClick={() => void act(createTask)}
          >
            创建改写任务
          </button>
        </footer>
      </article>

      {detailTarget && (
        <div
          className="rw-obj-mask"
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeDetail();
          }}
        >
          <div className="rw-obj-modal" role="dialog" aria-modal="true" aria-label="对象详情">
            <div className="rw-modal-head">
              <div>
                <h3>{detailTarget.name}</h3>
                <div className="small-muted">
                  {detailTarget.schema} · {objectTypeLabel(detailTarget.type)}
                </div>
              </div>
              <button className="mini-link" aria-label="关闭对象详情" onClick={closeDetail}>
                ✕
              </button>
            </div>
            <div className="rw-obj-body">
              {detailLoading && <div className="rw-detail-note">正在读取对象详情…</div>}
              {detailError && <div className="rw-detail-error">{detailError}</div>}
              {detail && (
                <>
                  <dl className="rw-detail-meta">
                    <div>
                      <dt>对象类型</dt>
                      <dd>{objectTypeLabel(detail.type)}</dd>
                    </div>
                    <div>
                      <dt>模式</dt>
                      <dd>{detail.schema}</dd>
                    </div>
                    <div>
                      <dt>估算行数</dt>
                      <dd className="mono">
                        {detail.approxRows == null ? "—" : detail.approxRows.toLocaleString()}
                      </dd>
                    </div>
                    <div>
                      <dt>估算大小</dt>
                      <dd className="mono">{formatBytes(detail.approxBytes)}</dd>
                    </div>
                    <div>
                      <dt>DDL 状态</dt>
                      <dd>
                        <span
                          className={`rw-last ${
                            detail.ddlStatus === "OK"
                              ? "ok"
                              : detail.ddlStatus === "NO_PERMISSION" || detail.ddlStatus === "FAILED"
                                ? "failed"
                                : "review"
                          }`}
                        >
                          {DDL_STATE[detail.ddlStatus] ?? detail.ddlStatus}
                        </span>
                      </dd>
                    </div>
                    <div>
                      <dt>列数</dt>
                      <dd className="mono">{detail.columns.length}</dd>
                    </div>
                  </dl>
                  {detail.ddlError && <div className="rw-detail-error">{detail.ddlError}</div>}
                  <div className="rw-detail">
                    <div className="rw-detail-cols">
                      <div className="rw-detail-pane">
                        <div className="rw-detail-head">源 DDL</div>
                        <SqlCodeBlock
                          sql={detail.ddl}
                          className="rw-detail-code"
                          ariaLabel="源对象 DDL"
                          emptyText="（未采集到 DDL）"
                        />
                      </div>
                      <div className="rw-detail-pane">
                        <div className="rw-detail-head">列属性</div>
                        <div className="rw-detail-coltable">
                          <table>
                            <thead>
                              <tr>
                                <th>列</th>
                                <th>类型</th>
                                <th>长度</th>
                                <th>可空</th>
                              </tr>
                            </thead>
                            <tbody>
                              {detail.columns.map((col) => (
                                <tr key={col.name}>
                                  <td title={col.name}>{col.name}</td>
                                  <td title={col.type}>{col.type}</td>
                                  <td>{col.size || "—"}</td>
                                  <td>{col.nullable ? "是" : "否"}</td>
                                </tr>
                              ))}
                              {!detail.columns.length && (
                                <tr>
                                  <td colSpan={4}>（无列定义）</td>
                                </tr>
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      <RewriteTaskList state={state} refreshToken={refreshToken} />
    </>
  );
}
