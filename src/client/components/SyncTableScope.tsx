import React, { useEffect, useRef, useState } from "react";
import { request, requestKey, type Datasource } from "../api.ts";

type Scope = "SELECTED" | "SCHEMAS" | "DATABASE";
type Table = {
  tableId: string;
  namespace: string;
  name: string;
  kind: string;
  estimatedRows: number | null;
  quality: string;
};
type Name = { namespace: string; name: string };
type Job = {
  jobId: string;
  status: string;
  processed?: number;
  total?: number;
  manifestId?: string;
  errorCode?: string;
};
export type FrozenTableScope = {
  manifestId: string;
  hash: string;
  revision: number;
  total: number;
  visibleTables: number;
  excludedDescendants: number;
  items: {
    tableId: string;
    namespace: string;
    name: string;
    structureHash: string;
    partitionTreeHash: string;
    included: number;
    exclusionReason: string | null;
  }[];
};
const nameOf = (table: Name): Name => ({
  namespace: table.namespace,
  name: table.name,
});
const keyOf = (name: Name) => JSON.stringify([name.namespace, name.name]);

/** Server-expanded, immutable TABLE inventory. Selection survives pagination; no hidden all-results selection. */
export function SyncTableScope({
  source,
  onFrozen,
}: {
  source: Datasource;
  onFrozen?: (scope: FrozenTableScope | null) => void;
}) {
  const [scope, setScope] = useState<Scope>("SELECTED");
  const [namespaces, setNamespaces] = useState<string[]>([]);
  const [chosenNamespaces, setChosenNamespaces] = useState<string[]>([]);
  const [namespace, setNamespace] = useState("");
  const [search, setSearch] = useState("");
  const [offset, setOffset] = useState(0);
  const [tables, setTables] = useState<Table[]>([]);
  const [hasNext, setHasNext] = useState(false);
  const [selected, setSelected] = useState<Record<string, Name>>({});
  const [excluded, setExcluded] = useState<Record<string, Name>>({});
  const [loading, setLoading] = useState(false);
  const [freezing, setFreezing] = useState(false);
  const [error, setError] = useState("");
  const [job, setJob] = useState<Job | null>(null);
  const [frozen, setFrozen] = useState<FrozenTableScope | null>(null);
  const [manifestOffset, setManifestOffset] = useState(0);
  const generation = useRef(0);
  const callback = useRef(onFrozen);
  callback.current = onFrozen;
  const ownerLabel = source.type === "ORACLE" ? "属主 Owner" : "Schema";
  const invalidate = () => {
    generation.current++;
    setJob(null);
    setFrozen(null);
    setManifestOffset(0);
    setError("");
    setFreezing(false);
    callback.current?.(null);
  };
  useEffect(() => {
    let stopped = false;
    void request<string[]>(
      `/sync/catalog/${encodeURIComponent(source.id)}/namespaces`,
    )
      .then((values) => {
        if (stopped) return;
        if (!Array.isArray(values)) throw new Error("命名空间响应不合法");
        setNamespaces(values);
        // Preselect the first namespace the database actually reports: the datasource itself no
        // longer carries a schema, so there is no stored value to prefer.
        if (values.length) {
          setNamespace(values[0]);
          setChosenNamespaces([values[0]]);
        }
      })
      .catch((failure) => {
        if (!stopped) setError((failure as Error).message);
      });
    return () => {
      stopped = true;
      generation.current++;
    };
  }, [source.id, source.revision]);
  useEffect(() => {
    let stopped = false;
    setLoading(true);
    setTables([]);
    const query = new URLSearchParams({
      offset: String(offset),
      limit: "25",
      search,
    });
    if (namespace) query.set("namespace", namespace);
    void request<{
      items: Table[];
      hasNext: boolean;
      datasourceRevision: number;
    }>(`/sync/catalog/${encodeURIComponent(source.id)}/tables?${query}`)
      .then((page) => {
        if (stopped) return;
        if (
          !Array.isArray(page.items) ||
          page.datasourceRevision !== source.revision
        )
          throw new Error("数据源版本已变化，请刷新工作台");
        setTables(page.items);
        setHasNext(page.hasNext);
      })
      .catch((failure) => {
        if (!stopped) setError((failure as Error).message);
      })
      .finally(() => {
        if (!stopped) setLoading(false);
      });
    return () => {
      stopped = true;
    };
  }, [source.id, source.revision, namespace, search, offset]);
  useEffect(() => {
    if (!job || !["QUEUED", "RUNNING"].includes(job.status)) return;
    let stopped = false;
    const token = generation.current;
    const timer = setTimeout(() => {
      void request<Job>(`/sync/manifest-jobs/${encodeURIComponent(job.jobId)}`)
        .then(async (latest) => {
          if (stopped || token !== generation.current) return;
          if (latest.status === "FAILED")
            setError(`表集预检失败：${latest.errorCode ?? "UNKNOWN"}`);
          if (latest.status === "SUCCEEDED" && latest.manifestId) {
            const manifest = await request<FrozenTableScope>(
              `/sync/manifests/${encodeURIComponent(latest.manifestId)}?offset=0&limit=25`,
            );
            if (!stopped && token === generation.current) {
              setFrozen(manifest);
              setJob(latest);
              callback.current?.(manifest);
            }
          } else setJob(latest);
        })
        .catch((failure) => {
          if (!stopped && token === generation.current) {
            setError((failure as Error).message);
            setJob({ ...job, status: "OBSERVATION_FAILED" });
          }
        });
    }, 1000);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [job]);
  async function freeze() {
    invalidate();
    const token = generation.current;
    setFreezing(true);
    try {
      const result = await request<Job>(
        "/sync/manifests",
        "POST",
        {
          datasourceId: source.id,
          expectedDatasourceRevision: source.revision,
          scope,
          namespaces: scope === "SCHEMAS" ? chosenNamespaces : [],
          include: scope === "SELECTED" ? Object.values(selected) : [],
          exclude: Object.values(excluded),
        },
        `manifest-${requestKey()}`,
      );
      if (token === generation.current) setJob(result);
    } catch (failure) {
      if (token === generation.current) setError((failure as Error).message);
    } finally {
      if (token === generation.current) setFreezing(false);
    }
  }
  async function pageManifest(next: number) {
    if (!frozen) return;
    const token = generation.current;
    try {
      const page = await request<FrozenTableScope>(
        `/sync/manifests/${encodeURIComponent(frozen.manifestId)}?offset=${next}&limit=25`,
      );
      if (token === generation.current) {
        setFrozen(page);
        setManifestOffset(next);
      }
    } catch (failure) {
      if (token === generation.current) setError((failure as Error).message);
    }
  }
  const active =
    freezing || (!!job && ["QUEUED", "RUNNING"].includes(job.status));
  const valid =
    scope === "SELECTED"
      ? Object.keys(selected).length > 0
      : scope === "SCHEMAS"
        ? chosenNamespaces.length > 0
        : true;
  return (
    <section className="sy-table-scope" aria-label="表集与分区预检">
      <p className="small-muted">
        范围仅包含可见表，不迁移视图、函数等其他对象。目录统计为估算值；冻结结构清单不代表已建立数据一致性快照。
      </p>
      <div className="rw-config">
        <label className="field">
          迁移范围
          <select
            className="select"
            value={scope}
            onChange={(event) => {
              invalidate();
              setScope(event.target.value as Scope);
            }}
          >
            <option value="SELECTED">选择单表或多表</option>
            <option value="SCHEMAS">所选 {ownerLabel} 的全部表</option>
            <option value="DATABASE">当前数据库全部可见表</option>
          </select>
        </label>
        {scope === "SCHEMAS" && (
          <label className="field">
            选择 {ownerLabel}
            <select
              aria-label={`选择 ${ownerLabel}`}
              className="select"
              multiple
              value={chosenNamespaces}
              onChange={(event) => {
                invalidate();
                setChosenNamespaces(
                  Array.from(
                    event.target.selectedOptions,
                    (option) => option.value,
                  ),
                );
              }}
            >
              {namespaces.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </label>
        )}
        <label className="field">
          目录 {ownerLabel}
          <select
            className="select"
            value={namespace}
            onChange={(event) => {
              setNamespace(event.target.value);
              setOffset(0);
            }}
          >
            <option value="">全部可见</option>
            {namespaces.map((name) => (
              <option key={name}>{name}</option>
            ))}
          </select>
        </label>
        <label className="field">
          搜索表
          <input
            className="input"
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              setOffset(0);
            }}
          />
        </label>
      </div>
      <p className="small-muted">
        已选择 {Object.keys(selected).length} 张表；已明确排除{" "}
        {Object.keys(excluded).length} 张表。目录筛选只影响当前列表。
      </p>
      {error && (
        <div className="error-box" role="alert">
          {error}
        </div>
      )}
      {loading ? (
        <p role="status">正在读取表目录…</p>
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>{scope === "SELECTED" ? "选择表" : "排除此表"}</th>
                <th>{ownerLabel}</th>
                <th>表名</th>
                <th>类型</th>
                <th>估算行数</th>
              </tr>
            </thead>
            <tbody>
              {tables.map((table) => (
                <tr key={table.tableId}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`${scope === "SELECTED" ? "选择" : "排除"} ${table.namespace}.${table.name}`}
                      checked={
                        !!(scope === "SELECTED" ? selected : excluded)[
                          keyOf(table)
                        ]
                      }
                      onChange={(event) => {
                        invalidate();
                        const checked = event.target.checked;
                        const update = (old: Record<string, Name>) => {
                          const next = { ...old };
                          if (checked) next[keyOf(table)] = nameOf(table);
                          else delete next[keyOf(table)];
                          return next;
                        };
                        if (scope === "SELECTED") setSelected(update);
                        else setExcluded(update);
                      }}
                    />
                  </td>
                  <td>{table.namespace}</td>
                  <td>{table.name}</td>
                  <td>{table.kind}</td>
                  <td>
                    {table.estimatedRows == null
                      ? "未知"
                      : `≈ ${table.estimatedRows.toLocaleString()}`}
                  </td>
                </tr>
              ))}
              {tables.length === 0 && (
                <tr>
                  <td colSpan={5}>没有符合条件的可见表</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      <div className="sy-actions">
        <button
          className="btn"
          disabled={loading || offset === 0}
          onClick={() => setOffset(Math.max(0, offset - 25))}
        >
          上一页表
        </button>
        <span>目录第 {Math.floor(offset / 25) + 1} 页</span>
        <button
          className="btn"
          disabled={loading || !hasNext}
          onClick={() => setOffset(offset + 25)}
        >
          下一页表
        </button>
        <button
          className="btn primary"
          disabled={!valid || active}
          onClick={() => void freeze()}
        >
          冻结表集并预检分区
        </button>
      </div>
      {job && (
        <p role="status">
          表集预检：{job.status} · 已检查 {job.processed ?? 0} /{" "}
          {job.total ?? "待展开"}
          {job.status === "OBSERVATION_FAILED" && (
            <button
              className="btn"
              onClick={() => setJob({ ...job, status: "RUNNING" })}
            >
              重新获取进度
            </button>
          )}
        </p>
      )}
      {frozen && (
        <div className="sy-manifest-result">
          <p>
            冻结清单：{frozen.total} 个逻辑表；{frozen.excludedDescendants}{" "}
            个子表已由父表覆盖。不可见表数量未知。
          </p>
          <p className="small-muted">
            版本 {frozen.revision} · 摘要 {frozen.hash.slice(0, 16)} ·{" "}
            {frozen.manifestId}
          </p>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>冻结表</th>
                  <th>读取策略</th>
                  <th>结构指纹</th>
                  <th>分区指纹</th>
                </tr>
              </thead>
              <tbody>
                {frozen.items.map((table) => (
                  <tr key={table.tableId}>
                    <td>
                      {table.namespace}.{table.name}
                    </td>
                    <td>
                      {table.included
                        ? "逻辑表统一读取"
                        : "由已选父表覆盖，不重复读取"}
                    </td>
                    <td>{table.structureHash.slice(0, 12)}</td>
                    <td>{table.partitionTreeHash.slice(0, 12)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="sy-actions">
            <button
              className="btn"
              disabled={manifestOffset === 0}
              onClick={() =>
                void pageManifest(Math.max(0, manifestOffset - 25))
              }
            >
              上一页清单
            </button>
            <button
              className="btn"
              disabled={manifestOffset + 25 >= frozen.visibleTables}
              onClick={() => void pageManifest(manifestOffset + 25)}
            >
              下一页清单
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
