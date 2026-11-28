import React, { useEffect, useMemo, useState } from "react";
import { request } from "../../api.ts";
import { conditionLabel, type IncrementalCondition, type TableMapping } from "../../syncClient.ts";
import {
  ConditionValueInput,
  conditionValueValid,
  useConditionColumn,
} from "./ConditionValueInput.tsx";
import { Overlay } from "./Overlay.tsx";
import { Pager, type PageResult } from "./SyncEvidence.tsx";

/** 目标端可作为回滚边界的列：只保留数值与日期时间，和源条件值的类型族一一对应。 */
interface BoundaryColumn {
  name: string;
  type: string;
  nullable?: boolean;
  valueType?: "NUMBER" | "DATE" | "DATETIME" | "UNSUPPORTED";
}

/**
 * 目标表上可作为回滚边界的列。
 *
 * <p>只在用户展开回滚后才请求：默认口径是「跟随增量字段映射到的目标列」，不需要
 * 目标表目录；只有要挑「另一个字段」时才需要这份清单。
 */
function useBoundaryColumns(
  datasourceId: string | undefined,
  table: string | undefined,
  keyword: string,
  enabled: boolean,
) {
  const [state, setState] = useState<{ items: BoundaryColumn[]; total: number }>({
    items: [],
    total: 0,
  });
  useEffect(() => {
    if (!enabled || !datasourceId || !table) {
      setState({ items: [], total: 0 });
      return;
    }
    let alive = true;
    const i = table.indexOf(".");
    void request<PageResult>(
      // pageSize 只能是 10/20/50（PageRules 硬约束），回滚字段是窄清单，取 50 足够。
      `/sync/catalog/${datasourceId}/columns?${new URLSearchParams({ page: "0", pageSize: "50", keyword, conditionOnly: "true" })}`,
      "POST",
      { namespace: table.slice(0, i), name: table.slice(i + 1) },
    )
      .then((r) => {
        if (alive)
          setState({
            items: (r.items ?? []) as unknown as BoundaryColumn[],
            total: r.total ?? 0,
          });
      })
      .catch(() => alive && setState({ items: [], total: 0 }));
    return () => {
      alive = false;
    };
  }, [datasourceId, table, keyword, enabled]);
  return state;
}

export function ConditionEditor({
  datasourceId,
  sourceTable,
  targetDatasourceId,
  mapping,
  condition,
  onSave,
  onClose,
}: {
  datasourceId: string;
  sourceTable: string;
  /** 目标数据源：回滚字段下拉要读目标表结构。缺失时退化为「只能跟随映射」。 */
  targetDatasourceId?: string;
  /** 该对象组的映射，用于取目标表与目标增量列；缺失时仅编辑条件。 */
  mapping?: TableMapping;
  condition?: IncrementalCondition;
  onSave: (condition: IncrementalCondition) => void;
  onClose: () => void;
}) {
  const [value, setValue] = useState<IncrementalCondition>(
    condition ?? {
      field: "",
      operator: ">=",
      value: "",
      timezone: "Asia/Shanghai",
    },
  );
  const [page, setPage] = useState(0),
    [size, setSize] = useState(10),
    [keyword, setKeyword] = useState("");
  const [data, setData] = useState<PageResult>(),
    [error, setError] = useState(""),
    [loading, setLoading] = useState(false);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    const i = sourceTable.indexOf(".");
    void request<PageResult>(
      `/sync/catalog/${datasourceId}/columns?${new URLSearchParams({ page: String(page), pageSize: String(size), keyword, conditionOnly: "true" })}`,
      "POST",
      { namespace: sourceTable.slice(0, i), name: sourceTable.slice(i + 1) },
    )
      .then((r) => {
        if (alive) {
          setData(r);
          setPage(r.page);
          setError("");
        }
      })
      .catch((e) => alive && setError(e.message))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [datasourceId, sourceTable, page, size, keyword]);
  const selected = useConditionColumn(datasourceId, sourceTable, value.field);
  const patch = (next: Partial<IncrementalCondition>) =>
    setValue((v) => ({ ...v, ...next }));

  const rollbackEnabled = Boolean(value.rollback?.enabled);
  const rollbackValue = value.rollback?.value ?? null;
  const rollbackField = value.rollback?.field ?? "";
  /** 回滚操作符：空 = 沿用源条件，非空则单独生效。 */
  const rollbackOperator = value.rollback?.operator ?? "";

  /**
   * 目标端的增量列：回滚按目标表执行，删除条件必须落在目标库里真实存在的列上。
   * 源列与目标列不一定同名（如 ENTRY_NO → business_key），因此从映射里取，
   * 而不是把源列名直接当目标列名用。
   */
  const targetField = useMemo(() => {
    if (!mapping) return undefined;
    if (mapping.columns.length === 0) return value.field;
    const hit = mapping.columns.find(
      (column) => column.sourceColumn === value.field,
    );
    if (!hit || hit.ignored) return undefined;
    return hit.targetColumn;
  }, [mapping, value.field]);
  const targetTable = mapping?.targetTable;
  const targetPlaceholder = targetTable ?? "目标表";

  // 回滚字段下拉：只在展开回滚时才取目标表目录。
  const [boundaryKeyword, setBoundaryKeyword] = useState("");
  const boundaries = useBoundaryColumns(
    targetDatasourceId,
    targetTable,
    boundaryKeyword,
    rollbackEnabled,
  );
  /**
   * 候选列不按源条件的类型族过滤：回滚值是按**目标列**自己的类型单独填写的，
   * 用写入时间 etl_time 圈范围是常见运维诉求。跨族时条件值会被清空重填，
   * 后端也会要求显式给值（不会把源值顺延过去）。
   */
  const candidates = boundaries.items;

  // 显式指定了回滚字段时，条件值的输入控件要跟随该目标列的类型，而不是源列。
  const rollbackColumnSource = useConditionColumn(
    targetDatasourceId,
    targetTable,
    rollbackField || undefined,
  );
  const rollbackColumn = rollbackField
    ? rollbackColumnSource.column
    : selected.column;
  /**
   * 生效的回滚值：
   *  - 跟随映射：未单独填写时沿用源条件值（同一个值删同一个边界，最省事也最不易错）；
   *  - 显式指定字段：**不沿用**源值。用户挑的列可能连类型族都不同（数值 → 时间），
   *    把源值顺延过去只会写出一个跨类型的删除条件。
   */
  const effectiveRollbackValue = rollbackField
    ? (rollbackValue ?? "")
    : (rollbackValue ?? value.value);
  /** 生效的回滚操作符：单独指定优先，否则跟随源条件。 */
  const effectiveRollbackOperator =
    rollbackOperator || value.operator;

  function toggleRollback(enabled: boolean) {
    /*
     * 勾选/取消勾选本身不改变源条件，只切换回滚开关。
     *
     * <p>这里**不**把 rollback.value 预置成源值：一旦预置，用户在回滚卡片里
     * 换字段时就会带着一个属于别的类型族的值，且界面上看不出它是"自动带过来的"。
     * 用 null 表示"还没单独填"，渲染时再按 effectiveRollbackValue 回落为源值，
     * 这样既显示源值、又不把源值固化成用户的显式选择。
     */
    patch({
      rollback: enabled
        ? {
            enabled: true,
            value: rollbackValue,
            field: rollbackField || null,
            operator: rollbackOperator || null,
          }
        : { enabled: false },
    });
  }

  function changeBoundary(field: string) {
    patch({
      rollback: {
        enabled: true,
        // 换边界列后原值多半不再适用（数值↔时间），清空让用户重填。
        value: field === rollbackField ? rollbackValue : null,
        field: field || null,
        operator: rollbackOperator || null,
      },
    });
  }

  function changeRollbackOperator(operator: "" | ">" | ">=") {
    patch({
      rollback: {
        enabled: true,
        value: rollbackValue,
        field: rollbackField || null,
        operator: operator || null,
      },
    });
  }

  /*
   * 保存按钮可用性。
   *
   * <p>硬性前提只有一条：源条件本身成立（选了字段、值合法、操作符是 > 或 >=）。
   * 回滚区**不做**硬校验——勾选开关、换字段、换操作符这些动作不能把按钮变灰，
   * 否则用户一开始就点不动「保存」去保存一个尚未填完的回滚配置。
   *
   * <p>回滚不完整时由保存动作给出具体提示（见 submit），把"能不能点"与
   * "点下去缺什么"分开：前者只反映源条件，后者精确指出回滚还缺哪一项。
   */
  const sourceReady =
    Boolean(value.field) &&
    conditionValueValid(value.value, selected.column, value.timezone) &&
    [">", ">="].includes(value.operator);
  const saveable = sourceReady;

  /** 回滚配置的缺口：null 表示可以保存，否则返回要展示给用户的提示。 */
  const rollbackBlocker: string | null = (() => {
    if (!rollbackEnabled) return null;
    if (!rollbackField && !targetField)
      return "回滚需要目标列：请先在字段映射中保留增量字段，或在回滚范围里指定其他字段";
    if (!effectiveRollbackValue.trim()) return "请填写回滚条件值";
    if (
      !conditionValueValid(
        effectiveRollbackValue,
        rollbackColumn,
        value.timezone,
      )
    )
      return "回滚条件值与该字段类型不匹配";
    return null;
  })();

  return (
    <Overlay onClose={onClose}>
      <div className="om-modal" role="dialog" aria-label="增量条件">
        <section
          className="om-modal-card inc-condition-editor"
          role="region"
          aria-label="增量条件配置"
        >
          <header>
            <div>
              <b>增量条件</b>
              <p className="small-muted mono">{sourceTable}</p>
            </div>
            <button
              className="btn sm"
              onClick={onClose}
              aria-label="关闭条件配置"
            >
              ×
            </button>
          </header>

          {/* 回滚开关提到顶部：它是本弹窗唯一的破坏性动作，必须先于取值细节被看到。
              放在右栏最底部时，长字段清单会把它挤出视野。 */}
          <div
            className={`inc-rollback-bar${rollbackEnabled ? " on" : ""}`}
          >
            <label className="inc-rollback-head">
              <input
                type="checkbox"
                aria-label="是否回滚目标库数据"
                checked={rollbackEnabled}
                onChange={(e) => toggleRollback(e.target.checked)}
              />
              <span>
                <b>是否回滚目标库数据</b>
                <small>
                  先按同一条件删除目标范围，再迁移；迁移失败不自动恢复
                </small>
              </span>
            </label>
          </div>

          <div className="inc-condition-body">
            <div className="inc-condition-left">
              <section className="inc-panel">
                <div className="inc-panel-h">
                  <span>可作条件的字段</span>
                  <small>数值 / 时间</small>
                </div>
                <div className="inc-panel-b">
                  <input
                    className="inc-search"
                    aria-label="检索条件字段"
                    placeholder="搜索数值 / 时间字段"
                    value={keyword}
                    onChange={(e) => {
                      setKeyword(e.target.value);
                      setPage(0);
                    }}
                  />
                  <div className="tbl-wrap inc-field-tbl">
                    <table className="tbl">
                      <thead>
                        <tr>
                          <th>字段</th>
                          <th>类型</th>
                          <th>可空</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data?.items.map((c) => (
                          <tr
                            key={String(c.name)}
                            className={value.field === c.name ? "selected" : ""}
                          >
                            <td>
                              <button
                                className="sy-link mono"
                                onClick={() => {
                                  if (value.field !== c.name)
                                    patch({
                                      field: String(c.name),
                                      value: "",
                                      upperValue: undefined,
                                      // 换了条件字段就等于换了类型族，旧的边界列选择
                                      // 可能已不兼容，一并清掉。
                                      rollback: value.rollback
                                        ? { enabled: value.rollback.enabled }
                                        : undefined,
                                    });
                                }}
                              >
                                {String(c.name)}
                                {value.field === c.name ? " ✓" : ""}
                              </button>
                            </td>
                            <td className="mono">{String(c.type)}</td>
                            <td>{c.nullable ? "是" : "否"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {!loading && data?.total === 0 && (
                    <p className="small-muted">没有符合条件的字段</p>
                  )}
                  <Pager
                    data={data}
                    page={page}
                    size={size}
                    onPage={setPage}
                    onSize={setSize}
                  />
                </div>
              </section>

              {/* 回滚卡片紧贴条件字段表下方：两者边界必须能一眼对照，
                  分栏摆到右栏底部时中间隔着表单，关系就看不出来了。 */}
              {rollbackEnabled && (
                <section className="inc-rollback">
                  <div className="inc-panel-h">
                    <span>回滚范围</span>
                    <small>目标库删除边界</small>
                  </div>
                  <div className="inc-rollback-body">
                    <div className="inc-rollback-row">
                      <span>目标表</span>
                      <b className="mono">{targetPlaceholder}</b>
                    </div>
                    <div className="inc-rollback-row">
                      <span>目标增量列</span>
                      {targetField ? (
                        <b className="mono">{targetField}</b>
                      ) : (
                        <b className="danger">
                          未映射 · 请先在字段映射中保留该列
                        </b>
                      )}
                    </div>
                    <label className="field">
                      <span>回滚字段</span>
                      <select
                        aria-label="回滚字段"
                        value={rollbackField}
                        disabled={!targetDatasourceId || !targetTable}
                        onChange={(e) => changeBoundary(e.target.value)}
                      >
                        <option value="">
                          {targetField
                            ? `跟随增量字段 → ${targetField}`
                            : "跟随增量字段映射"}
                        </option>
                        {candidates.map((c) => (
                          <option key={c.name} value={c.name}>
                            {c.name}
                            {c.type ? ` · ${c.type}` : ""}
                          </option>
                        ))}
                      </select>
                    </label>
                    {boundaries.total > 10 && (
                      <input
                        className="inc-search"
                        aria-label="检索回滚字段"
                        placeholder="搜索目标表数值 / 时间字段"
                        value={boundaryKeyword}
                        onChange={(e) => setBoundaryKeyword(e.target.value)}
                      />
                    )}
                    {/* 回滚操作符：默认跟随源条件，但可以单独选。
                        源按 id >= 100 取数、回滚按 etl_time > x 只删本轮写入，
                        这种组合本来就是合法的，不该被迫和源条件用一个操作符。 */}
                    <label className="field">
                      <span>回滚操作符</span>
                      <select
                        aria-label="回滚操作符"
                        value={rollbackOperator}
                        onChange={(e) =>
                          changeRollbackOperator(
                            e.target.value as "" | ">" | ">=",
                          )
                        }
                      >
                        <option value="">
                          跟随条件（{value.operator}）
                        </option>
                        {[">", ">="].map((op) => (
                          <option key={op} value={op}>
                            {op}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="field">
                      <span>回滚条件值</span>
                      <ConditionValueInput
                        label="回滚条件值"
                        value={effectiveRollbackValue}
                        column={rollbackColumn}
                        timezone={value.timezone}
                        onChange={(next) =>
                          patch({
                            rollback: {
                              enabled: true,
                              value: next,
                              field: rollbackField || null,
                              operator: rollbackOperator || null,
                            },
                          })
                        }
                      />
                    </label>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={Boolean(rollbackField)}
                      title={
                        rollbackField
                          ? "已指定其他回滚字段，请按该字段类型填写回滚值"
                          : "回滚值与源条件值相同"
                      }
                      onClick={() =>
                        patch({
                          rollback: {
                            enabled: true,
                            value: null,
                            field: rollbackField || null,
                            operator: rollbackOperator || null,
                          },
                        })
                      }
                    >
                      使用源条件值
                    </button>
                    <p className="mono inc-rollback-expr">
                      {(rollbackField || targetField) ?? "?"}{" "}
                      {effectiveRollbackOperator} {effectiveRollbackValue || "?"}
                    </p>
                    {/*
                     * 配置完整时给一条明确的"会发生什么"，而不是只靠上面那条
                     * 模糊的"可能删除未补回的数据"。用户填完边界后最需要确认的是
                     * "到底删哪一批"，这里把目标表、列、操作符、值完整拼成一句话。
                     * 仅在无缺口时显示，避免与 rollbackBlocker 的报错并列打架。
                     */}
                    {!rollbackBlocker && (rollbackField || targetField) && (
                      <p className="inc-rollback-confirm" role="status">
                        <b>回滚将删除</b>{" "}
                        <span className="mono">
                          {targetPlaceholder}
                        </span>{" "}
                        中{" "}
                        <span className="mono">
                          {rollbackField || targetField}
                        </span>{" "}
                        {effectiveRollbackOperator}{" "}
                        <span className="mono">
                          {effectiveRollbackValue || "?"}
                        </span>{" "}
                        条件范围内的数据，删除后不可恢复。
                      </p>
                    )}
                    {rollbackBlocker && (
                      <p className="notice danger">{rollbackBlocker}</p>
                    )}
                    {(rollbackValue != null &&
                      rollbackValue !== value.value) ||
                    (rollbackOperator &&
                      rollbackOperator !== value.operator) ? (
                      <p className="notice danger">
                        删除边界与源读取不同，可能删除未补回的数据或保留重复数据。
                      </p>
                    ) : null}
                    {rollbackField && rollbackField !== targetField && (
                      <p className="notice">
                        按目标列 <b className="mono">{rollbackField}</b>{" "}
                        圈定删除范围，与增量字段映射到的{" "}
                        <b className="mono">{targetField ?? "未映射列"}</b> 不同。
                      </p>
                    )}
                    {rollbackColumnSource.error && rollbackField && (
                      <p className="notice danger">
                        {rollbackColumnSource.error}
                      </p>
                    )}
                  </div>
                </section>
              )}
            </div>

            <section className="inc-condition-fields inc-panel">
              <div className="inc-panel-h">
                <span>条件设置</span>
                <small>{conditionLabel(value)}</small>
              </div>
              <div className="inc-panel-b">
                <label className="field">
                  <span>条件字段</span>
                  <input
                    aria-label="已选条件字段"
                    value={value.field}
                    readOnly
                    placeholder="从左侧选择"
                  />
                </label>
                <label className="field">
                  <span>操作符</span>
                  <select
                    aria-label="增量操作符"
                    value={value.operator}
                    onChange={(e) =>
                      patch({
                        operator: e.target
                          .value as IncrementalCondition["operator"],
                        upperValue: undefined,
                      })
                    }
                  >
                    {![">", ">="].includes(value.operator) && (
                      <option value={value.operator} disabled>
                        旧条件已停用，请重选
                      </option>
                    )}
                    {[">", ">="].map((op) => (
                      <option key={op} value={op}>
                        {op}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>条件值</span>
                  <ConditionValueInput
                    value={value.value}
                    column={selected.column}
                    timezone={value.timezone}
                    onChange={(v) => patch({ value: v, upperValue: undefined })}
                  />
                </label>
                <label className="field">
                  <span>条件时区</span>
                  <input
                    aria-label="条件时区"
                    value={value.timezone ?? ""}
                    onChange={(e) => patch({ timezone: e.target.value })}
                    placeholder="Asia/Shanghai，或值中使用 +08:00"
                  />
                </label>
                <p className="hint">
                  日期只能选择今天之前；日期时间精确到秒。NULL 不匹配。
                </p>
                <div className="inc-condition-preview mono">
                  {conditionLabel(value)}
                </div>
              </div>
            </section>
          </div>
          {selected.error && (
            <p role="alert" className="error">
              {selected.error}
            </p>
          )}
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
          <footer>
            <button className="btn" onClick={onClose}>
              取消
            </button>
            <button
              className="btn primary"
              disabled={!saveable}
              onClick={() => {
                /*
                 * 按钮只看源条件是否成立（见 saveable）。回滚缺项不拦点击，
                 * 而是在这里精确报出缺什么——用户点了保存却发现按钮一直灰着
                 * 才是最难受的体验。提示已渲染在回滚卡片里，这里再兜一次
                 * （防止卡片被滚出视野时用户不知道点不动的原因）。
                 */
                if (rollbackBlocker) {
                  setError(rollbackBlocker);
                  return;
                }
                setError("");
                /*
                 * 跟随映射且用户没单独改过值时，`rollbackValue` 仍是 null。
                 * 这表示"用源条件值"，后端 rollbackValue() 会回落到 value，
                 * 所以这里保持 null 即可——不要把源值固化成显式值，
                 * 否则之后改源条件值时回滚边界不会跟着走。
                 */
                onSave({
                  ...value,
                  upperValue: undefined,
                  rollback: rollbackEnabled
                    ? {
                        enabled: true,
                        value: rollbackValue,
                        ...(rollbackField ? { field: rollbackField } : {}),
                        ...(rollbackOperator
                          ? { operator: rollbackOperator as ">" | ">=" }
                          : {}),
                      }
                    : { enabled: false },
                });
                onClose();
              }}
            >
              保存条件
            </button>
          </footer>
        </section>
      </div>
    </Overlay>
  );
}