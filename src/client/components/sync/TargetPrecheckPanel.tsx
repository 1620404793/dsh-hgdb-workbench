import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  analyzeTarget,
  type MigrationMode,
  type MigrationTaskConfig,
  type ScopeKind,
  type TargetAction,
  type TargetAnalysis,
  type TargetAnalysisItem,
  type WriteMode,
} from "../../syncClient.ts";

const ACTIONS: { id: TargetAction; name: string }[] = [
  { id: "CREATE_NEW", name: "新建目标表" },
  { id: "MATCH_EXISTING", name: "写入已有表" },
  { id: "OVERWRITE_RECREATE", name: "受控覆盖重建" },
  { id: "SKIP", name: "跳过" },
];

export interface ActionPatch {
  sourceTable: string;
  targetTable: string;
  targetAction: TargetAction;
  writeMode: WriteMode;
}

export function TargetPrecheckPanel({
  config,
  scopeKind,
  onApply,
  onEnableCreateSchema,
  onFixTargetNamespace,
}: {
  config: MigrationTaskConfig;
  /** 迁移范围类型：全库 / 全 Schema 的全量迁移对重复对象默认跳过。 */
  scopeKind: ScopeKind;
  onApply: (patches: ActionPatch[]) => void;
  onEnableCreateSchema: (enabled: boolean) => void;
  /** 命名空间非法时，按目标库类型把目标表改成合法值。 */
  onFixTargetNamespace?: (sourceTable: string, targetTable: string) => void;
}) {
  const [analysis, setAnalysis] = useState<TargetAnalysis | null>(null);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(10);
  const [expanded, setExpanded] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  /** 每个分页只自动应用一次建议；用户手改过的行不会被再次覆盖。 */
  const appliedPages = useRef<Set<string>>(new Set());

  const run = useCallback(async () => {
    if (!config.sourceDatasourceId || !config.targetDatasourceId) {
      setError("请先选择源与目标数据源");
      return;
    }
    if (config.tables.length === 0) {
      setError("请先在迁移范围选择对象");
      return;
    }
    setLoading(true);
    setError("");
    try {
      const result = await analyzeTarget({
        sourceDatasourceId: config.sourceDatasourceId,
        sourceRevision: config.sourceRevision,
        targetDatasourceId: config.targetDatasourceId,
        targetRevision: config.targetRevision,
        mode: config.mode,
        tables: config.tables.map((table) => ({
          sourceTable: table.sourceTable,
          targetTable: table.targetTable,
        })),
        targetSchema: config.target?.schema ?? "",
        schemaMapping: config.target?.schemaMapping ?? {},
        createSchema: config.target?.createSchema ?? false,
        page,
        pageSize,
      });
      setAnalysis(result);
      const pageKey = `${page}:${pageSize}`;
      if (!appliedPages.current.has(pageKey) && result.items.length > 0) {
        appliedPages.current.add(pageKey);
        onApply(recommendations(result.items, config.mode, scopeKind));
      }
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setLoading(false);
    }
  }, [config, page, pageSize, onApply, scopeKind]);

  useEffect(() => {
    void run();
    // 数据源、范围或目标 Schema 变化后重新分析；动作调整不应触发重新分析。
  }, [
    config.sourceDatasourceId,
    config.targetDatasourceId,
    config.target?.schema,
    config.target?.createSchema,
    config.tables.length,
    page,
    pageSize,
  ]);

  function batch(action: TargetAction) {
    if (!analysis) return;
    const patches = analysis.items.map((item) => ({
      sourceTable: item.sourceTable,
      targetTable: item.targetTable,
      targetAction: action,
      writeMode:
        action === "SKIP"
          ? ("INSERT" as WriteMode)
          : config.mode === "FULL"
            ? ("INSERT" as WriteMode)
            : ("UPSERT" as WriteMode),
    }));
    onApply(patches);
  }

  function patch(item: TargetAnalysisItem, action: TargetAction) {
    onApply([
      {
        sourceTable: item.sourceTable,
        targetTable: item.targetTable,
        targetAction: action,
        writeMode:
          config.mode === "FULL" ? "INSERT" : item.recommendedWriteMode,
      },
    ]);
  }

  /** 分页选择变化后重置建议应用记录，让新页面的对象拿到默认动作。 */
  function changePageSize(size: number) {
    setPageSize(size);
    setPage(0);
    appliedPages.current.clear();
  }

  return (
    <div className="sy-precheck">
      <div className="sy-precheck-bar">
        <div>
          <b>目标对象预检</b>
          <span className="small-muted">
            {" "}
            只读分析，不建 Schema、不建表；动作确认后随任务冻结
          </span>
        </div>
        <div className="sy-actions">
          <button className="btn" disabled={loading} onClick={() => void run()}>
            {loading ? "分析中…" : "重新分析"}
          </button>
        </div>
      </div>

      {error && <div className="notice danger">{error}</div>}

      {/* 阻断级问题必须最先看到：这类配置在执行时必然被目标库拒绝，
          不能让它和「Schema 缺失」这类可修复提示混在一起。 */}
      {analysis?.blocking && (
        <div className="notice danger" role="alert">
          <div>
            <b>目标表命名空间非法，无法执行</b>
            <span className="small-muted">
              {" "}
              · {analysis.blockedCount ?? 1} 个对象受影响
            </span>
          </div>
          <p style={{ margin: "6px 0 0" }}>{analysis.blockingReason}</p>
          {(() => {
            const first = analysis.items.find((item) => item.blocking);
            if (!first?.suggestedTargetTable) return null;
            return (
              <button
                className="btn sm"
                style={{ marginTop: 8 }}
                onClick={() => onFixTargetNamespace?.(first.sourceTable, first.suggestedTargetTable!)}
              >
                修正为 {first.suggestedTargetTable}
              </button>
            );
          })()}
        </div>
      )}

      {analysis && (
        <>
          <div className={`notice ${analysis.schemaExists ? "" : "warn"}`}>
            <div>
              <b>{analysis.schemaExists ? "目标 Schema 已存在" : "目标 Schema 缺失"}</b>
              <span className="small-muted"> · {analysis.schemaReason}</span>
            </div>
            {!analysis.schemaExists && analysis.schemaCreateSupported && (
              <label className="sy-check" style={{ marginTop: 6 }}>
                <input
                  type="checkbox"
                  checked={config.target?.createSchema ?? false}
                  onChange={(event) => onEnableCreateSchema(event.target.checked)}
                />
                执行前自动创建目标 Schema（该 Schema 下所有表强制新建）
              </label>
            )}
          </div>

          <div className="sy-batch">
            <span className="small-muted">批量打标：</span>
            {ACTIONS.map((action) => (
              <button
                key={action.id}
                className="btn sm"
                onClick={() => batch(action.id)}
              >
                全部设为{action.name}
              </button>
            ))}
            <button
              className="btn sm primary"
              onClick={() => onApply(recommendations(analysis.items, config.mode, scopeKind))}
            >
              应用建议（本页）
            </button>
            {config.mode === "FULL" && (scopeKind === "DATABASE" || scopeKind === "SCHEMAS") && (
              <span className="small-muted">
                全库 / 全 Schema 全量：目标已有同名对象的表默认跳过，不做数据迁移；可在此改为写入或覆盖
              </span>
            )}
          </div>

          <div className="tblwrap" style={{ maxHeight: 420 }}>
            <table className="tbl">
              <thead>
                <tr>
                  <th>源表</th>
                  <th>目标表</th>
                  <th style={{ width: 90 }}>同名</th>
                  <th style={{ width: 150 }}>目标动作</th>
                  <th style={{ width: 80 }}>写入</th>
                  <th style={{ width: 110 }}>列校验</th>
                  <th style={{ width: 70 }}>明细</th>
                </tr>
              </thead>
              <tbody>
                {analysis.items.map((item) => {
                  const current = config.tables.find(
                    (table) => table.sourceTable === item.sourceTable,
                  );
                  return (
                    <React.Fragment key={item.sourceTable}>
                      <tr>
                        <td className="mono" style={{ fontSize: 11 }}>
                          {item.sourceTable}
                        </td>
                        <td className="mono" style={{ fontSize: 11 }}>
                          {item.targetTable}
                        </td>
                        <td>
                          <span className={`chip ${item.targetExists ? "warn" : "ok"}`}>
                            {item.targetExists ? "已存在" : "不存在"}
                          </span>
                        </td>
                        <td>
                          <select
                            aria-label={`目标动作 ${item.sourceTable}`}
                            value={current?.targetAction ?? item.recommendedAction}
                            onChange={(event) =>
                              patch(item, event.target.value as TargetAction)
                            }
                          >
                            {ACTIONS.map((action) => (
                              <option key={action.id} value={action.id}>
                                {action.name}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td>{current?.writeMode ?? item.recommendedWriteMode}</td>
                        <td>
                          {item.compatible === null ? (
                            <span className="chip ghost">新建</span>
                          ) : item.compatible ? (
                            <span className="chip ok">兼容</span>
                          ) : (
                            <span className="chip danger">需处理</span>
                          )}
                        </td>
                        <td>
                          <button
                            className="btn sm"
                            onClick={() =>
                              setExpanded((value) =>
                                value === item.sourceTable ? "" : item.sourceTable,
                              )
                            }
                          >
                            {expanded === item.sourceTable ? "收起" : "查看"}
                          </button>
                        </td>
                      </tr>
                      {expanded === item.sourceTable && (
                        <tr>
                          <td colSpan={7}>
                            {item.issues.length > 0 && (
                              <div className="sy-issues">
                                {item.issues.map((issue, index) => (
                                  <div key={index} className="small-muted">
                                    · {issue}
                                  </div>
                                ))}
                              </div>
                            )}
                            {item.columns.length > 0 ? (
                              <div className="sy-col-grid">
                                {item.columns.map((column) => (
                                  <div key={column.sourceColumn} className="sy-col-item">
                                    <span className="mono">{column.sourceColumn}</span>
                                    <span className="wy-arrow">→</span>
                                    <span className="mono">{column.targetColumn}</span>
                                    <span className={`chip ${column.status === "OK" ? "ok" : column.status === "WARN" ? "warn" : "danger"}`}>
                                      {column.status}
                                    </span>
                                    <span className="small-muted">
                                      {column.targetType}
                                      {column.actualType ? ` / 实际 ${column.actualType}` : ""}
                                    </span>
                                  </div>
                                ))}
                              </div>
                            ) : (
                              <span className="small-muted">
                                目标不存在，按源结构新建；列映射在高级对象映射中可调整
                              </span>
                            )}
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="sy-actions">
            <label
              className="field"
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                whiteSpace: "nowrap",
                flex: "none",
              }}
            >
              每页
              <select
                aria-label="预检每页条数"
                value={pageSize}
                onChange={(event) => changePageSize(Number(event.target.value))}
              >
                {[10, 20, 50].map((size) => (
                  <option key={size} value={size}>
                    {size}
                  </option>
                ))}
              </select>
            </label>
            <button
              className="btn"
              disabled={page === 0 || loading}
              onClick={() => setPage((value) => Math.max(0, value - 1))}
            >
              上一页
            </button>
            <span className="small-muted">
              第 {page + 1} / {Math.max(1, Math.ceil(analysis.total / pageSize))} 页 · 共{" "}
              {analysis.total} 张表
            </span>
            <button
              className="btn"
              disabled={(page + 1) * pageSize >= analysis.total || loading}
              onClick={() => setPage((value) => value + 1)}
            >
              下一页
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function recommendations(
  items: TargetAnalysisItem[],
  mode: MigrationMode,
  scopeKind: ScopeKind,
): ActionPatch[] {
  // 全库 / 全 Schema 的全量迁移：目标已有同名对象默认「跳过」——不对该表做数据迁移，
  // 报告里会以 SKIPPED 呈现；用户仍可逐表或批量改为写入 / 覆盖。
  const skipExisting = mode === "FULL" && (scopeKind === "DATABASE" || scopeKind === "SCHEMAS");
  return items.map((item) => {
    const action: TargetAction =
      skipExisting && item.targetExists ? "SKIP" : item.recommendedAction;
    return {
      sourceTable: item.sourceTable,
      targetTable: item.targetTable,
      targetAction: action,
      writeMode:
        action === "SKIP"
          ? ("INSERT" as WriteMode)
          : mode === "FULL"
            ? ("INSERT" as WriteMode)
            : item.recommendedWriteMode,
    };
  });
}
