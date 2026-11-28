import { isManualMapping } from "../../syncClient.ts";
import { Pager, type PageResult } from "./SyncEvidence.tsx";
import { request } from "../../api.ts";
import { waitForSyncSelection } from "../../eventStream.ts";
import React, { useEffect, useMemo, useRef, useState } from "react";
import type { Datasource } from "../../api.ts";
import {
  catalogTables,
  expandScope,
  listNamespaces,
  type ColumnMapping,
  type MigrationScope,
  type MigrationTarget,
  type ScopeTableItem,
  type TableMapping,
} from "../../syncClient.ts";
import { ObjectMappingCanvas } from "./ObjectMappingCanvas.tsx";
import { matchNamespace, resolveBrowsingNamespace } from "./scopeNamespace.ts";
import {
  boundTargetNamespace,
  resolveTargetNamespace,
  targetLockedToSingleNamespace,
} from "./targetNamespace.ts";

const DEFAULT_NAMESPACE: Record<string, string> = {
  POSTGRESQL: "public",
  HGDB: "public",
  ORACLE: "APP",
  MYSQL: "sales",
  SQLSERVER: "dbo",
};

function fallbackNamespace(datasource?: Datasource) {
  if (!datasource) return "public";
  if (datasource.schemaName?.trim()) return datasource.schemaName.trim();
  if (datasource.type === "MYSQL") return datasource.databaseName;
  if (datasource.type === "ORACLE") return datasource.username.toUpperCase();
  return DEFAULT_NAMESPACE[datasource.type] ?? "public";
}

export function MigrationScopePanel({
  source,
  target,
  mode = "FULL",
  scope,
  targetConfig,
  tables,
  onScope,
  onTarget,
  onTables,
  onColumns,
  expandRef,
  initialNamespace,
  onBrowseNamespace,
  onCanvasMappings,
}: {
  mode?: string;
  source?: Datasource;
  target?: Datasource;
  scope: MigrationScope;
  targetConfig: MigrationTarget;
  tables: TableMapping[];
  onScope: (next: MigrationScope) => void;
  onTarget: (next: MigrationTarget) => void;
  onTables: (next: TableMapping[]) => void;
  onColumns: (sourceTable: string, columns: ColumnMapping[]) => void;
  /** 编辑器在「下一步」时触发整段范围展开；每次渲染刷新为最新闭包。 */
  expandRef?: { current: (() => Promise<number>) | null };
  /**
   * 上一次浏览的 Schema。第 2 步面板是条件挂载的，去第 3 步再回来会重新挂载，
   * 若不带回这个值，用户没保存的浏览位置就丢了。它只是界面状态，**不进任务配置**，
   * 因此不会影响保存与执行判定。
   */
  initialNamespace?: string;
  onBrowseNamespace?: (name: string) => void;
  /**
   * 高级异构对象映射的产出。
   *
   * <p>全量模式下它与「选择表」的勾选结果**互相隔离**：这里只上报人工指定的
   * 源表 → 目标表 + 字段对应，编辑器把它作为人工优先映射覆盖到执行期生成的同名映射上。
   */
  onCanvasMappings?: (mappings: TableMapping[]) => void;
}) {
  const [namespaces, setNamespaces] = useState<string[]>([]);
  const [targetNamespaces, setTargetNamespaces] = useState<string[]>([]);
  const [namespace, setNamespace] = useState("");
  const [search, setSearch] = useState("");
  const [offset, setOffset] = useState(0);
  const [items, setItems] = useState<ScopeTableItem[]>([]);
  const [hasNext, setHasNext] = useState(false);
  const [size, setSize] = useState(10);
  const [catalogPage, setCatalogPage] = useState<PageResult>();
  const [loading, setLoading] = useState(false);
  const [expanding, setExpanding] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [showCanvas, setShowCanvas] = useState(false);
  /**
   * 画布自己的映射集合（全量模式下的「高级异构对象映射」）。
   *
   * <p>为什么必须与 config.tables 分开：上方「选择表」勾出来的表是**要迁移的对象清单**，
   * 而画布表达的是**人工指定的源→目标字段对应**，两者语义不同。
   * 共用一个数组会互相污染——在画布上删一个节点，等于把用户勾选的迁移对象也删了；
   * 反过来勾选一张表，画布就多出一对不存在的映射。
   *
   * <p>增量/CDC 模式仍然沿用 config.tables：那两种模式的对象组本身就带映射语义，
   * 拆开反而要改执行侧的契约，风险大于收益。
   */
  const [canvasTables, setCanvasTables] = useState<TableMapping[]>([]);
  // 画布只在 SELECTED 下有意义；离开该范围时收起，避免切回来时意外展开。
  useEffect(() => {
    if (scope.kind !== "SELECTED") setShowCanvas(false);
  }, [scope.kind]);
  const [showCreate, setShowCreate] = useState(false);
  const [createName, setCreateName] = useState("");
  /** 服务端只读预览的预计表数；null 表示尚未取到或范围不合法。 */
  const [preview, setPreview] = useState<{
    total: number;
    schemas: number;
    maxTables: number;
  } | null>(null);
  const [previewing, setPreviewing] = useState(false);

  const defaultNamespace = fallbackNamespace(source);
  const targetDefault = targetConfig.schema || fallbackNamespace(target);

  /**
   * 用户是否手动切过 Schema 下拉。
   *
   * <p>编辑任务时下拉要停在「上次保存的那个 Schema」，但绝不能因此把用户的操作顶掉：
   * 一旦用户自己选了别的 Schema，后续任何重渲染都不该把它改回去。用 ref 而不是 state，
   * 是因为它只用于抑制初始化，不参与渲染。
   */
  const namespaceTouched = useRef(false);

  useEffect(() => {
    if (!source) {
      setNamespaces([]);
      return;
    }
    let alive = true;
    void listNamespaces(source.id)
      .then((values) => {
        if (!alive) return;
        setNamespaces(values);
        // 已经手动选过就尊重当前选择，不再按配置覆盖。
        if (!namespaceTouched.current) {
          // 优先级：上次浏览位置（面板重挂载）→ 配置回显 → 数据源默认。
          const restored = initialNamespace
            ? matchNamespace(initialNamespace, values)
            : "";
          setNamespace(
            restored ||
              resolveBrowsingNamespace(
                scope,
                tables,
                values,
                defaultNamespace,
              ),
          );
        }
        setOffset(0);
      })
      .catch((failure) => alive && setError((failure as Error).message));
    return () => {
      alive = false;
    };
    // scope / tables 不进依赖：它们每次配置变更都会变新对象，进依赖会让下拉在
    // 编辑过程中被反复重置。回显只需要在「换数据源 / 换版本」时算一次，
    // 之后由用户操作或下面的「恢复上次选择」按钮驱动。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source?.id, source?.revision]);

  useEffect(() => {
    if (!target) {
      setTargetNamespaces([]);
      return;
    }
    let alive = true;
    void listNamespaces(target.id)
      .then((values) => alive && setTargetNamespaces(values))
      .catch(() => alive && setTargetNamespaces([]));
    return () => {
      alive = false;
    };
  }, [target?.id, target?.revision]);

  useEffect(() => {
    if (!source || scope.kind !== "SELECTED") return;
    let alive = true;
    setLoading(true);
    void catalogTables(source.id, namespace, search, offset, size)
      .then((page) => {
        if (!alive) return;
        if (page.datasourceRevision !== source.revision)
          throw new Error("数据源版本已变化，请刷新工作台");
        setItems(page.items);
        setHasNext(page.hasNext);
        setCatalogPage(page);
        setOffset(page.page * size);
      })
      .catch((failure) => alive && setError((failure as Error).message))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [
    source?.id,
    source?.revision,
    namespace,
    search,
    offset,
    size,
    scope.kind,
  ]);

  const selected = useMemo(
    () => new Set(tables.map((table) => table.sourceTable)),
    [tables],
  );

  function newTable(namespaceName: string, name: string): TableMapping {
    // 目标 namespace 必须按目标库类型收敛：MySQL 只能落在绑定库，
    // 直接把源 Schema 名（如 public）搬过去会被后端拒绝。详见 targetNamespace.ts。
    const mapped = resolveTargetNamespace(
      namespaceName,
      targetConfig.schema,
      targetConfig.schemaMapping,
      target,
    );
    return {
      mappingOrigin: "SCOPE",
      sourceTable: `${namespaceName}.${name}`,
      targetTable: `${mapped}.${name}`,
      targetAction: "CREATE_NEW",
      writeMode: "INSERT",
      columns: [],
    };
  }

  function toggle(item: ScopeTableItem) {
    const key = `${item.namespace}.${item.name}`;
    const next = selected.has(key)
      ? tables.filter((table) => table.sourceTable !== key)
      : [...tables, newTable(item.namespace, item.name)];
    onTables(next);
    onScope({
      ...scope,
      kind: "SELECTED",
      selectionId: null,
      includeTables: next.map((table) => table.sourceTable),
    });
  }

  async function expandAndApply() {
    if (!source) return 0;
    setExpanding(true);
    setError("");
    setNotice("");
    try {
      const result = await request<{ selectionId: string }>(
        "/sync/selections",
        "POST",
        {
          datasourceId: source.id,
          expectedRevision: source.revision,
          scope: scope.kind,
          namespaces: scope.namespaces,
          includeTables:
            scope.kind === "SELECTED"
              ? tables.map((t) => t.sourceTable)
              : scope.includeTables,
          excludeTables: scope.excludeTables,
        },
      );
      const ready = await waitForSyncSelection(result.selectionId, () =>
        request<{ status: string; summary: { objects: number } }>(
          `/sync/selections/${result.selectionId}`,
        ),
      );
      if (scope.kind !== "SELECTED") onTables(tables.filter(isManualMapping));
      onScope({
        ...scope,
        includeTables:
          scope.kind === "SELECTED"
            ? tables.map((t) => t.sourceTable)
            : scope.includeTables,
        selectionId: result.selectionId,
      });
      setNotice(`已冻结 ${ready.summary.objects} 个对象`);
      return Number(ready.summary.objects);
    } catch (failure) {
      setError((failure as Error).message);
      return 0;
    } finally {
      setExpanding(false);
    }
  }

  function mapNamespace(sourceNamespace: string, requested: string) {
    // 逐 Schema 映射同样按目标库类型收敛：MySQL/Oracle 只能落到绑定命名空间，
    // 用户输入别的名字也不能真的写进 targetTable。
    const targetNamespace = resolveTargetNamespace(
      sourceNamespace,
      requested,
      undefined,
      target,
    );
    const nextMapping = { ...targetConfig.schemaMapping };
    if (targetNamespace) nextMapping[sourceNamespace] = targetNamespace;
    else delete nextMapping[sourceNamespace];
    onTarget({ ...targetConfig, schemaMapping: nextMapping });
    const previous = targetConfig.schema || sourceNamespace;
    onTables(
      tables.map((table) => {
        if (
          isManualMapping(table) ||
          !table.sourceTable.startsWith(`${sourceNamespace}.`)
        )
          return table;
        if (!table.targetTable.startsWith(`${previous}.`)) return table;
        const name = table.targetTable.slice(previous.length + 1);
        return {
          ...table,
          targetTable: `${targetNamespace || previous}.${name}`,
        };
      }),
    );
  }

  const schemaNamespaces = useMemo(() => {
    if (scope.kind === "SCHEMAS") return scope.namespaces;
    if (scope.kind === "DATABASE")
      return Array.from(
        new Set(tables.map((table) => table.sourceTable.split(".")[0])),
      );
    return [];
  }, [scope.kind, scope.namespaces, tables]);

  const createSchemaSupported = target?.type !== "ORACLE";
  /** 目标库是否只能使用一个命名空间（MySQL 绑定库 / Oracle 用户）。 */
  const targetNsLocked = targetLockedToSingleNamespace(target);
  const targetNamespaceLockReason =
    target?.type === "MYSQL"
      ? `MySQL 的表只能写入数据源绑定的库 ${boundTargetNamespace(target) || "（未绑定）"}`
      : target?.type === "ORACLE"
        ? `Oracle 的 Schema 即用户，只能写入 ${boundTargetNamespace(target) || "（未绑定）"}`
        : "";

  /**
   * 非逐表范围的「预计表数」走服务端只读展开，不在前端按目录页大小估算。
   * 展开结果与真正应用时同一套口径（同样的预算与过滤），只是不落库。
   *
   * 依赖必须用字符串化后的 namespaces：上游每次渲染都传新数组，
   * 直接依赖引用会让全库/多 Schema 场景每帧都发请求。
   */
  const previewKey =
    scope.kind === "SCHEMAS" ? [...scope.namespaces].sort().join("\u0001") : "";
  const excludeKey = [...scope.excludeTables].sort().join("\u0001");
  useEffect(() => {
    if (mode !== "FULL" || scope.kind === "SELECTED" || !source) {
      setPreview(null);
      return;
    }
    if (scope.kind === "SCHEMAS" && !previewKey) {
      setPreview(null);
      return;
    }
    let alive = true;
    setPreviewing(true);
    void expandScope({
      datasourceId: source.id,
      expectedRevision: source.revision,
      scope: scope.kind,
      namespaces: previewKey ? previewKey.split("\u0001") : [],
      includeTables: [],
      excludeTables: excludeKey ? excludeKey.split("\u0001") : [],
    })
      .then((result) => {
        if (!alive) return;
        setPreview({
          total: result.total,
          schemas: new Set(result.items.map((item) => item.namespace)).size,
          maxTables: result.maxTables,
        });
      })
      // 预览失败不打断配置：真正应用时会给出完整错误，这里静默降级为「—」。
      .catch(() => alive && setPreview(null))
      .finally(() => alive && setPreviewing(false));
    return () => {
      alive = false;
    };
  }, [mode, scope.kind, previewKey, excludeKey, source?.id, source?.revision]);

  // 每次渲染把最新的展开闭包交给编辑器；「下一步」据此自动展开全库 / 全 Schema 范围。
  useEffect(() => {
    if (!expandRef) return;
    expandRef.current = expandAndApply;
    return () => {
      if (expandRef) expandRef.current = null;
    };
  });

  return (
    <div className="sy-scope">
      {mode === "FULL" && (
        <>
          <div className="sy-range" role="radiogroup" aria-label="迁移范围">
            {[
              ["SELECTED", "选择表", "逐表选择，支持跨页保持选择"],
              ["SCHEMAS", "选中 Schema", "该 Schema 下的全部表"],
              ["DATABASE", "全库", "当前库所有可见 Schema 的全部表"],
            ].map(([kind, name, note]) => {
              const on = scope.kind === kind;
              return (
                <button
                  key={kind}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  className={`sy-range-card ${on ? "on" : ""}`}
                  onClick={() => {
                    onScope({
                      ...scope,
                      selectionId: null,
                      kind: kind as MigrationScope["kind"],
                    });
                    setOffset(0);
                  }}
                >
                  <span className="sy-range-head">
                    <span className="sy-range-dot" aria-hidden="true" />
                    <span className="name">{name}</span>
                  </span>
                  <span className="note">{note}</span>
                </button>
              );
            })}
          </div>

          {error && <div className="notice danger">{error}</div>}
          {notice && <div className="notice">{notice}</div>}

          {scope.kind === "SELECTED" ? (
            <div className="sy-browse">
              <div className="sy-browse-bar">
                <label className="field">
                  Schema
                  <select
                    value={namespace}
                    onChange={(event) => {
                      namespaceTouched.current = true;
                      setNamespace(event.target.value);
                      setOffset(0);
                      // 上报给编辑器，供面板重挂载时恢复；不写入任务配置。
                      onBrowseNamespace?.(event.target.value);
                    }}
                  >
                    {namespaces.map((name) => (
                      <option key={name}>{name}</option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  搜索表
                  <input
                    aria-label="搜索源表"
                    value={search}
                    placeholder="按表名过滤"
                    onChange={(event) => {
                      setSearch(event.target.value);
                      setOffset(0);
                    }}
                  />
                </label>
                <span className="small-muted">已选择 {tables.length} 张表</span>
              </div>
              <div className="tblwrap" style={{ maxHeight: 320 }}>
                <table className="tbl">
                  <thead>
                    <tr>
                      <th style={{ width: 46 }}>选择</th>
                      <th>源表</th>
                      <th>目标表名</th>
                      <th style={{ width: 120 }}>类型</th>
                      <th style={{ width: 130 }}>估算行数</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((item) => {
                      const key = `${item.namespace}.${item.name}`;
                      const mapping = tables.find((t) => t.sourceTable === key);
                      return (
                        <tr key={key}>
                          <td>
                            <input
                              type="checkbox"
                              aria-label={`选择 ${key}`}
                              checked={selected.has(key)}
                              onChange={() => toggle(item)}
                            />
                          </td>
                          <td className="mono" style={{ fontSize: 12 }}>
                            {key}
                          </td>
                          <td>
                            {mapping ? (
                              <input
                                aria-label={`目标表名 ${key}`}
                                value={mapping.targetTable.slice(
                                  mapping.targetTable.lastIndexOf(".") + 1,
                                )}
                                onChange={(e) =>
                                  onTables(
                                    tables.map((t) =>
                                      t.sourceTable === key
                                        ? {
                                            ...t,
                                            mappingOrigin: "MANUAL",
                                            targetTable:
                                              mapping.targetTable.slice(
                                                0,
                                                mapping.targetTable.lastIndexOf(
                                                  ".",
                                                ) + 1,
                                              ) + e.target.value,
                                          }
                                        : t,
                                    ),
                                  )
                                }
                              />
                            ) : (
                              "—"
                            )}
                          </td>
                          <td>{item.kind}</td>
                          <td>
                            {item.estimatedRows == null
                              ? "未知"
                              : `≈ ${item.estimatedRows.toLocaleString()}`}
                          </td>
                        </tr>
                      );
                    })}
                    {!loading && items.length === 0 && (
                      <tr>
                        <td
                          colSpan={5}
                          style={{ textAlign: "center", padding: 18 }}
                        >
                          当前 Schema 没有可读的表
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              <Pager
                data={catalogPage}
                page={Math.floor(offset / size)}
                size={size}
                onPage={(p) => setOffset(p * size)}
                onSize={setSize}
              />
            </div>
          ) : (
            <div className="sy-expand">
              {scope.kind === "SCHEMAS" ? (
                <div className="sy-schema-picker" aria-label="选择 Schema">
                  <div className="sy-schema-head">
                    <span className="sy-schema-title">选择 Schema</span>
                    <span className="sy-count" data-tone={scope.namespaces.length ? "on" : "off"}>
                      已选 {scope.namespaces.length} / {namespaces.length}
                    </span>
                  </div>
                  <div className="sy-schema-tools">
                    <button
                      type="button"
                      className="btn sm"
                      disabled={namespaces.length === 0}
                      onClick={() => onScope({ ...scope, namespaces: [...namespaces] })}
                    >
                      全选
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={scope.namespaces.length === 0}
                      onClick={() => onScope({ ...scope, namespaces: [] })}
                    >
                      清空
                    </button>
                  </div>
                  <div className="sy-schema-chips">
                    {namespaces.map((name) => {
                      const on = scope.namespaces.includes(name);
                      return (
                        <button
                          key={name}
                          type="button"
                          aria-pressed={on}
                          className={`sy-schema-chip ${on ? "on" : ""}`}
                          onClick={() =>
                            onScope({
                              ...scope,
                              namespaces: on
                                ? scope.namespaces.filter(
                                    (item) => item !== name,
                                  )
                                : [...scope.namespaces, name],
                            })
                          }
                        >
                          <span className="sy-schema-mark" aria-hidden="true" />
                          <span className="mono">{name}</span>
                        </button>
                      );
                    })}
                    {namespaces.length === 0 && (
                      <p className="small-muted">当前数据源没有可读 Schema</p>
                    )}
                  </div>
                  {scope.namespaces.length === 0 && (
                    <p className="sy-schema-hint">至少选择一个 Schema 才能展开范围</p>
                  )}
                </div>
              ) : (
                <div className="sy-db-scope">
                  <div className="sy-db-scope-head">
                    <span className="sy-db-scope-dot" aria-hidden="true" />
                    <span className="sy-schema-title">全库范围</span>
                    <span className="small-muted">当前库内所有可见 Schema 的全部表</span>
                  </div>
                  <div className="sy-db-metrics">
                    <div className="sy-db-metric">
                      <span>可见 Schema</span>
                      <b>{preview ? preview.schemas : "—"}</b>
                    </div>
                    <div className="sy-db-metric">
                      <span>预计表数</span>
                      <b>{preview ? preview.total.toLocaleString() : "—"}</b>
                    </div>
                    <div className="sy-db-metric">
                      <span>已应用</span>
                      <b>{tables.length.toLocaleString()}</b>
                    </div>
                  </div>
                  <p className="sy-db-warn">
                    全库包含系统与运维表在内的所有可见对象；只要业务表请改用「选中 Schema」。
                  </p>
                </div>
              )}
              <div className="sy-actions">
                <button
                  className="btn primary"
                  disabled={
                    expanding ||
                    (scope.kind === "SCHEMAS" && scope.namespaces.length === 0)
                  }
                  onClick={() => void expandAndApply()}
                >
                  {expanding ? "展开中…" : "展开范围并应用"}
                </button>
                <span className="small-muted">
                  {previewing
                    ? "正在统计范围…"
                    : preview
                      ? `展开后 ${preview.total.toLocaleString()} 张表 · 同名映射`
                      : scope.kind === "SCHEMAS"
                        ? "展开后按同名映射到目标库"
                        : "点「下一步」时也会自动展开"}
                </span>
              </div>
            </div>
          )}

          <div className="sect" style={{ marginTop: 18 }}>
            <div className="sect-h">
              <span>目标 Schema</span>
              <span className="sect-n">{tables.length} 张表</span>
            </div>
            {/* 单行配置：写入 Schema + 自动创建开关。原来把开关放进一个大盒子里，
                和左侧下拉各撑一半高度，整块留白比内容还多。 */}
            <div className="sy-target-bar">
              <label className="sy-target-field" htmlFor="mtTargetSchema">
                <span>写入 Schema</span>
                {/* MySQL 只绑定一个库、Oracle 的 Schema 即用户：这两种目标不允许选别的命名空间，
                    因此不提供「按源同名映射」和「创建新 Schema」，只显示唯一合法值。 */}
                {targetNsLocked ? (
                  <select
                    id="mtTargetSchema"
                    aria-label="写入 Schema"
                    value={boundTargetNamespace(target)}
                    disabled
                    title={targetNamespaceLockReason}
                  >
                    <option value={boundTargetNamespace(target)}>
                      {boundTargetNamespace(target) || "—"}
                    </option>
                  </select>
                ) : (
                  <select
                    id="mtTargetSchema"
                    aria-label="写入 Schema"
                    value={targetConfig.schema}
                    onChange={(event) => {
                      if (event.target.value === "__create__") {
                        setCreateName(
                          scope.namespaces[0] || namespace || defaultNamespace,
                        );
                        setShowCreate(true);
                        return;
                      }
                      onTarget({ ...targetConfig, schema: event.target.value });
                    }}
                  >
                    <option value="">按源 Schema 同名映射</option>
                    {/* 保存的 Schema 若已从目标库删除，value 找不到对应 option 时下拉会显示
                        空白，看起来像"没配过"。把它作为一项显式列出并标注失效，
                        用户才能看出这里的配置需要重选。 */}
                    {targetConfig.schema &&
                      !targetNamespaces.includes(targetConfig.schema) && (
                        <option value={targetConfig.schema}>
                          {targetConfig.schema}（已不存在）
                        </option>
                      )}
                    {targetNamespaces.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                    <option value="__create__">＋ 创建新 Schema…</option>
                  </select>
                )}
                {targetNsLocked && (
                  <span className="hint">{targetNamespaceLockReason}</span>
                )}
              </label>

              <div className="sy-target-switch">
                {/* 用 span 而非 button：全局 `button:not(...)` 皮肤会给按钮刷白底，
                    把开关的蓝色轨道盖掉。role=switch + keydown 保留语义与键盘可达。 */}
                <span
                  role="switch"
                  tabIndex={createSchemaSupported ? 0 : -1}
                  aria-checked={targetConfig.createSchema}
                  aria-label="目标 Schema 缺失时自动创建"
                  aria-disabled={!createSchemaSupported}
                  className={`sy-switch ${targetConfig.createSchema ? "on" : ""} ${
                    createSchemaSupported ? "" : "disabled"
                  }`}
                  onClick={() => {
                    if (!createSchemaSupported) return;
                    onTarget({
                      ...targetConfig,
                      createSchema: !targetConfig.createSchema,
                    });
                  }}
                  onKeyDown={(event) => {
                    if (!createSchemaSupported) return;
                    if (event.key !== " " && event.key !== "Enter") return;
                    event.preventDefault();
                    onTarget({
                      ...targetConfig,
                      createSchema: !targetConfig.createSchema,
                    });
                  }}
                >
                  <span className="sy-switch-knob" aria-hidden="true" />
                </span>
                <span className="sy-target-switch-text">
                  <b>缺失时自动创建</b>
                  <small>
                    {!createSchemaSupported
                      ? "Oracle 的 Schema 即用户，必须由 DBA 预建"
                      : targetNsLocked
                        ? // 锁定目标是绑定库/固定用户，不存在"按源同名映射"这回事
                          targetConfig.createSchema
                          ? `所有对象写入 ${boundTargetNamespace(target)}`
                          : `${boundTargetNamespace(target)} 必须已存在`
                        : !targetConfig.schema
                          ? "未指定时按各源 Schema 同名映射"
                          : targetConfig.createSchema
                            ? `所有对象写入 ${targetConfig.schema}，缺失时创建`
                            : `所有对象写入 ${targetConfig.schema}，缺失则报错`}
                  </small>
                </span>
              </div>
            </div>

            {/* 只有一个源 Schema 时，上方的单值下拉已经完整表达映射关系，
                这张表只会重复同一件事，因此仅在多 Schema 时展开。 */}
            {schemaNamespaces.length > 1 && (
              <div className="sy-schema-map">
                <div className="sy-schema-map-head">
                  <span className="sy-schema-title">按源 Schema 分别映射</span>
                  <span className="small-muted">
                    {schemaNamespaces.length} 个源 Schema
                  </span>
                </div>
                <div className="tblwrap">
                  <table className="tbl">
                    <thead>
                      <tr>
                        <th>源 Schema</th>
                        <th>目标 Schema</th>
                        <th style={{ width: 120 }}>表数量</th>
                      </tr>
                    </thead>
                    <tbody>
                      {schemaNamespaces.map((name) => (
                        <tr key={name}>
                          <td className="mono">{name}</td>
                          <td>
                            <input
                              aria-label={`目标 Schema ${name}`}
                              value={
                                targetConfig.schemaMapping[name] ??
                                targetConfig.schema ??
                                name
                              }
                              onChange={(event) =>
                                mapNamespace(name, event.target.value)
                              }
                            />
                          </td>
                          <td>
                            {
                              tables.filter((table) =>
                                table.sourceTable.startsWith(`${name}.`),
                              ).length
                            }
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </>
      )}
      {/* 异构对象映射是「逐表选」专属能力：Schema / 全库 范围由服务端统一展开，
          没有可拖拽的固定对象集，因此只在 SELECTED 下给入口。增量与 CDC 的
          1 对 1 映射是必需环节，不走这个开关，保持原样常显。 */}
      <div className="sy-advanced">
        {mode === "FULL" && scope.kind === "SELECTED" && (
          <button
            type="button"
            className="sy-advanced-toggle"
            aria-expanded={showCanvas}
            onClick={() => setShowCanvas((current) => !current)}
          >
            {/* 标题里点明「仅追加」：这个画布产出的映射只会把源表数据全量追加到目标表，
                不做 upsert、不删目标既有行。用户看到「高级：异构对象映射」容易误以为
                还能配置覆盖/更新策略，提前说明能省掉一次试跑。 */}
            <span>{showCanvas ? "▾" : "▸"} 高级：异构对象映射（仅追加）</span>
            <span className="small-muted">
              左右拖拽对象、1 对 1 连线、列级拖拽匹配；只做源表数据全量追加
            </span>
          </button>
        )}
        {(mode !== "FULL" || (scope.kind === "SELECTED" && showCanvas)) && (
          /* 全量模式：画布读写自己的集合，完全不碰 config.tables（选表结果）。
             其他模式：沿用 config.tables —— 增量/CDC 的对象组本身承载映射语义。 */
          <ObjectMappingCanvas
            mode={mode}
            sourceDatasource={source}
            targetDatasource={target}
            sourceSchema={
              // 画布左右两栏要显示「用户正在看的那一对 Schema」，而不是数据源的默认值，
              // 否则下拉选了别的 Schema，画布还停在 public/dbo 上，看起来像映射错了。
              namespace ||
              resolveBrowsingNamespace(scope, tables, namespaces, defaultNamespace)
            }
            targetSchema={targetDefault}
            sourceNamespaces={namespaces}
            targetNamespaces={targetNamespaces}
            tables={mode === "FULL" ? canvasTables : tables}
            onTables={
              mode === "FULL"
                ? (next) => {
                    setCanvasTables(next);
                    // 同步上报给编辑器：执行期它要作为人工优先映射覆盖同名推断。
                    onCanvasMappings?.(next);
                  }
                : onTables
            }
            onColumns={onColumns}
          />
        )}
      </div>

      {showCreate && (
        <div className="om-modal" role="dialog" aria-label="创建新 Schema">
          <div className="om-modal-card" style={{ width: 420 }}>
            <header>
              <div>
                <b>创建新 Schema</b>
                <span className="small-muted">默认与源库同名，可修改</span>
              </div>
            </header>
            <label className="field">
              <span>Schema 名称</span>
              <input
                aria-label="新 Schema 名称"
                autoFocus
                value={createName}
                placeholder="例如 analytics"
                onChange={(event) => setCreateName(event.target.value)}
              />
            </label>
            <p className="hint" style={{ marginTop: 8 }}>
              保存后目标库缺失该 Schema 时会按「自动创建」处理，所有对象写入此
              Schema。
            </p>
            <div
              style={{
                display: "flex",
                justifyContent: "flex-end",
                gap: 8,
                marginTop: 14,
              }}
            >
              <button
                type="button"
                className="btn sm"
                onClick={() => setShowCreate(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn primary sm"
                disabled={!createName.trim()}
                onClick={() => {
                  const name = createName.trim();
                  if (!name) return;
                  const picked =
                    scope.kind === "SCHEMAS" && scope.namespaces.length > 0
                      ? scope.namespaces
                      : [namespace || defaultNamespace];
                  const schemaMapping = { ...targetConfig.schemaMapping };
                  for (const item of picked)
                    if (item) schemaMapping[item] = name;
                  onTarget({
                    ...targetConfig,
                    schema: name,
                    createSchema: true,
                    schemaMapping,
                  });
                  setShowCreate(false);
                }}
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
