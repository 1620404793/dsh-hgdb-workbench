import React, { useEffect, useState } from "react";
import { request, requestKey } from "../api.ts";

type Candidate = { type: string; note: string; recommended: boolean };
type Rule = {
  ruleId: string;
  sourceDb: string;
  sourceTypes: string[];
  targetType: string | null;
  policy: string;
  conditions: string[];
  /** MANUAL 规则的建议目标类型，按推荐顺序排列；targets 才是权威映射。 */
  candidates?: Candidate[];
};
type Override = {
  sourceDb: string;
  targetDb: string;
  ruleId: string;
  targetType: string;
  reason: string;
};
type Namespace = { sourceNamespace: string; targetNamespace: string };
type Version = {
  revision: number;
  hash: string;
  rules: Override[];
  namespaces: Namespace[];
};
const DATABASES = ["POSTGRESQL", "MYSQL", "ORACLE", "SQLSERVER"];

/** 与冻结的执行计划分离的持久化规则编辑器。 */
export function SyncMappingRules({
  sourceType,
  targetType,
}: {
  sourceType?: string;
  targetType?: string;
}) {
  const [sourceDb, setSourceDb] = useState(
    DATABASES.includes(sourceType ?? "") ? sourceType! : "POSTGRESQL",
  );
  const [targetDb, setTargetDb] = useState(
    DATABASES.includes(targetType ?? "") ? targetType! : "POSTGRESQL",
  );
  const [items, setItems] = useState<Rule[]>([]);
  const [overrides, setOverrides] = useState<Override[]>([]);
  const [namespaces, setNamespaces] = useState<Namespace[]>([]);
  const [revision, setRevision] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [reason, setReason] = useState("");
  const [search, setSearch] = useState("");
  const [dirty, setDirty] = useState(false);
  const ruleSetId = "workspace-default";

  useEffect(() => {
    let stopped = false;
    void (async () => {
      try {
        const versions = await request<{ revision: number }[]>(
          `/sync/mapping-rule-sets/${ruleSetId}/versions`,
        );
        if (!Array.isArray(versions)) throw new Error("映射版本响应不合法");
        const latest = versions.length
          ? await request<Version>(
              `/sync/mapping-rule-sets/${ruleSetId}/versions/${versions[0].revision}`,
            )
          : null;
        if (stopped) return;
        setRevision(latest?.revision ?? 0);
        setOverrides(latest?.rules ?? []);
        setNamespaces(latest?.namespaces ?? []);
        setLoaded(true);
      } catch (failure) {
        if (!stopped) setError((failure as Error).message);
      }
    })();
    return () => {
      stopped = true;
    };
  }, []);
  useEffect(() => {
    let stopped = false;
    setItems([]);
    setNotice("");
    void request<{ items: Rule[] }>(
      `/sync/mapping-defaults?sourceDb=${sourceDb}&targetDb=${targetDb}&limit=200`,
    )
      .then((result) => {
        if (!stopped) {
          if (!Array.isArray(result.items))
            throw new Error("默认映射响应不合法");
          setItems(result.items);
        }
      })
      .catch((failure) => {
        if (!stopped) setError((failure as Error).message);
      });
    return () => {
      stopped = true;
    };
  }, [sourceDb, targetDb]);

  function edit(rule: Rule, value: string) {
    setOverrides((current) => [
      ...current.filter(
        (entry) => entry.ruleId !== rule.ruleId || entry.targetDb !== targetDb,
      ),
      { sourceDb, targetDb, ruleId: rule.ruleId, targetType: value, reason },
    ]);
    setDirty(true);
    setNotice("");
  }
  async function save() {
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const rules = overrides.map((entry) => ({
        ...entry,
        reason: entry.reason || reason,
      }));
      if (rules.some((entry) => !entry.reason.trim()))
        throw new Error("请填写映射修改原因");
      const version = await request<Version>(
        `/sync/mapping-rule-sets/${ruleSetId}/versions`,
        "POST",
        { expectedRevision: revision, rules, namespaces },
        `mapping-${requestKey()}`,
      );
      setRevision(version.revision);
      setOverrides(version.rules);
      setNamespaces(version.namespaces);
      setDirty(false);
      setNotice(
        `已保存版本 ${version.revision} · ${version.hash.slice(0, 12)}`,
      );
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setSaving(false);
    }
  }
  const filtered = items.filter((rule) =>
    `${rule.sourceTypes.join(" ")} ${rule.targetType ?? ""}`
      .toLowerCase()
      .includes(search.toLowerCase()),
  );
  const overridden = overrides.filter((entry) => entry.targetDb === targetDb);
  return (
    <section aria-label="默认映射规则编辑器" className="sy-rules">
      <div className="sy-rules-bar">
        <div className="sy-flow">
          <label className="sy-sel">
            <span className="sy-sel-k">源库</span>
            <span className="sy-sel-w">
              <select
                className="select"
                value={sourceDb}
                onChange={(event) => setSourceDb(event.target.value)}
              >
                {DATABASES.map((db) => (
                  <option key={db}>{db}</option>
                ))}
              </select>
            </span>
          </label>
          <span className="sy-flow-arrow" aria-hidden="true">
            →
          </span>
          <label className="sy-sel">
            <span className="sy-sel-k">目标库</span>
            <span className="sy-sel-w">
              <select
                className="select"
                value={targetDb}
                onChange={(event) => setTargetDb(event.target.value)}
              >
                {DATABASES.map((db) => (
                  <option key={db}>{db}</option>
                ))}
              </select>
            </span>
          </label>
        </div>

        <div className="sy-metrics">
          <span className="sy-metric">
            <b>{items.length}</b>
            <i>规则</i>
          </span>
          <span className="sy-metric">
            <b className={overridden.length ? "is-on" : undefined}>
              {overridden.length}
            </b>
            <i>覆盖</i>
          </span>
          <span className="sy-metric">
            <b>{revision ? `v${revision}` : "—"}</b>
            <i>版本</i>
          </span>
        </div>

        <label className="sy-find">
          <input
            aria-label="筛选类型"
            placeholder="筛选"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
      </div>

      <div className="sy-rules-table">
        <table className="sy-table" aria-label="默认字段类型映射">
          <colgroup>
            <col style={{ width: "22%" }} />
            <col style={{ width: "36%" }} />
            <col style={{ width: "30%" }} />
            <col style={{ width: "12%" }} />
          </colgroup>
          <thead>
            <tr>
              <th>源类型</th>
              <th>目标类型</th>
              <th>条件</th>
              <th aria-label="操作" />
            </tr>
          </thead>
          <tbody>
            {filtered.map((rule) => {
              const override = overridden.find(
                (entry) => entry.ruleId === rule.ruleId,
              );
              const manual = !rule.targetType;
              return (
                <tr
                  key={rule.ruleId}
                  className={`sy-row${override ? " is-over" : ""}${
                    manual && !override ? " is-manual" : ""
                  }`}
                >
                  <td>
                    <span className="sy-types">
                      {rule.sourceTypes.map((type) => (
                        <code key={type} className="sy-type">
                          {type}
                        </code>
                      ))}
                    </span>
                  </td>
                  <td>
                    <div className="sy-map">
                      <input
                        className="sy-map-in"
                        aria-label={`${rule.ruleId} 目标类型`}
                        disabled={!loaded || saving}
                        value={override?.targetType ?? rule.targetType ?? ""}
                        placeholder="待定义"
                        spellCheck={false}
                        onChange={(event) => edit(rule, event.target.value)}
                      />
                      {override && rule.targetType && (
                        <s className="sy-map-def" title="默认映射">
                          {rule.targetType}
                        </s>
                      )}
                    </div>
                    {/* 候选来自后端 candidates：MANUAL 规则原本只能盲填，
                        这里把推荐项直接列出来，点一下即填入，理由随行展示。 */}
                    {manual && (rule.candidates?.length ?? 0) > 0 && (
                      <div className="sy-cand">
                        {rule.candidates!.map((candidate) => (
                          <button
                            key={candidate.type}
                            type="button"
                            className={`sy-cand-i ${
                              candidate.recommended ? "is-rec" : ""
                            } ${
                              (override?.targetType ?? "") === candidate.type
                                ? "is-on"
                                : ""
                            }`}
                            disabled={!loaded || saving}
                            title={candidate.note}
                            onClick={() => edit(rule, candidate.type)}
                          >
                            <code>{candidate.type}</code>
                            {candidate.recommended && <em>推荐</em>}
                          </button>
                        ))}
                      </div>
                    )}
                  </td>
                  <td className="sy-cond" title={rule.conditions.join("；")}>
                    {rule.conditions.join(" · ")}
                  </td>
                  <td className="sy-act">
                    <button
                      className="sy-reset"
                      type="button"
                      disabled={!override || saving}
                      title={override ? "恢复默认映射" : "未覆盖默认映射"}
                      onClick={() => {
                        setOverrides((current) =>
                          current.filter((entry) => entry !== override),
                        );
                        setDirty(true);
                      }}
                    >
                      重置
                    </button>
                  </td>
                </tr>
              );
            })}
            {!filtered.length && (
              <tr>
                <td colSpan={4} className="sy-rule-empty">
                  {search ? "无匹配" : loaded ? "—" : "读取中"}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <section className="sy-ns">
        <header className="sy-ns-h">
          <h4>
            命名空间映射
            {namespaces.length > 0 && <span>{namespaces.length}</span>}
          </h4>
          <button
            className="sy-add"
            type="button"
            disabled={!loaded || saving}
            onClick={() => {
              setNamespaces((rows) => [
                ...rows,
                { sourceNamespace: "", targetNamespace: "" },
              ]);
              setDirty(true);
            }}
          >
            <span aria-hidden="true">+</span>
            添加
          </button>
        </header>
        {namespaces.map((entry, index) => (
          <div className="sy-ns-row" key={index}>
            <input
              className="input"
              aria-label={`第 ${index + 1} 条源 Schema`}
              placeholder="源 Schema"
              disabled={saving}
              value={entry.sourceNamespace}
              onChange={(event) => {
                setNamespaces((rows) =>
                  rows.map((row, i) =>
                    i === index
                      ? { ...row, sourceNamespace: event.target.value }
                      : row,
                  ),
                );
                setDirty(true);
              }}
            />
            <span className="sy-ns-arrow" aria-hidden="true">
              →
            </span>
            <input
              className="input"
              aria-label={`第 ${index + 1} 条目标 Schema`}
              placeholder="目标 Schema"
              disabled={saving}
              value={entry.targetNamespace}
              onChange={(event) => {
                setNamespaces((rows) =>
                  rows.map((row, i) =>
                    i === index
                      ? { ...row, targetNamespace: event.target.value }
                      : row,
                  ),
                );
                setDirty(true);
              }}
            />
            <button
              className="sy-ns-del"
              type="button"
              disabled={saving}
              aria-label={`删除第 ${index + 1} 条命名空间映射`}
              title="删除这条命名空间映射"
              onClick={() => {
                setNamespaces((rows) => rows.filter((_, i) => i !== index));
                setDirty(true);
              }}
            >
              <span aria-hidden="true">×</span>
            </button>
          </div>
        ))}
        {!namespaces.length && <div className="sy-ns-empty">—</div>}
      </section>

      {error && (
        <p role="alert" className="sy-rule-status is-error">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="sy-rule-status is-ok">
          {notice}
        </p>
      )}

      <footer className="sy-rule-foot">
        <span className={`sy-save-state${dirty ? " is-dirty" : ""}`}>
          <i aria-hidden="true" />
          {dirty ? "未保存" : "已保存"}
        </span>
        <label className="sy-reason">
          <span className="sy-reason-k">原因</span>
          <input
            aria-label="修改原因"
            placeholder="必填"
            maxLength={1000}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        </label>
        <button
          className="btn primary"
          type="button"
          disabled={!loaded || saving || !dirty}
          title={dirty ? "保存为一个新的映射版本" : "没有待保存的修改"}
          onClick={() => void save()}
        >
          {saving ? "保存中" : "保存映射新版本"}
        </button>
      </footer>
    </section>
  );
}

