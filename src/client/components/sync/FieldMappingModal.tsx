import { Overlay } from "./Overlay.tsx";
import React, { useEffect, useState } from "react";
import type { Datasource } from "../../api.ts";
import { request } from "../../api.ts";
import type { ColumnMapping, CdcTableOptions } from "../../syncClient.ts";
import { CdcTablePanel } from "./CdcConfigPanel.tsx";
import {
  Pager,
  qs,
  type PageResult,
  type EvidenceRow,
} from "./SyncEvidence.tsx";
import { mappedConverter } from "./mappingTypes.ts";
type Node = { schema: string; name: string };
export function FieldMappingModal({
  node,
  otherNode,
  datasource,
  targetDatasource,
  columns = [],
  cdc = false,
  cdcOptions,
  onCdcOptions,
  onColumns,
  onClose,
}: {
  node?: Node;
  otherNode?: Node;
  datasource?: Datasource;
  targetDatasource?: Datasource;
  columns?: ColumnMapping[];
  cdc?: boolean;
  cdcOptions?: CdcTableOptions;
  onCdcOptions?: (value: CdcTableOptions) => void;
  onColumns: (c: ColumnMapping[]) => void;
  onClose: () => void;
}) {
  const [source, setSource] = useState<PageResult>(),
    [target, setTarget] = useState<PageResult>(),
    [proposed, setProposed] = useState(false),
    [sp, setSp] = useState(0),
    [tp, setTp] = useState(0),
    [ss, setSs] = useState(10),
    [ts, setTs] = useState(10),
    [sk, setSk] = useState(""),
    [tk, setTk] = useState(""),
    [selected, setSelected] = useState(""),
    [error, setError] = useState("");
  useEffect(() => {
    if (!node || !datasource) return;
    let alive = true;
    void request<PageResult>(
      `/sync/catalog/${datasource.id}/columns?${qs(sp, ss, sk)}`,
      "POST",
      { namespace: node.schema, name: node.name },
    )
      .then((r) => {
        if (alive) {
          setSource(r);
          setSp(r.page);
        }
      })
      .catch((e) => alive && setError(e.message));
    return () => {
      alive = false;
    };
  }, [node?.name, node?.schema, datasource?.id, sp, ss, sk]);
  useEffect(() => {
    if (!otherNode || !targetDatasource) return;
    setProposed(false);
    let alive = true;
    void request<PageResult>(
      `/sync/catalog/${targetDatasource.id}/columns?${qs(tp, ts, tk)}`,
      "POST",
      { namespace: otherNode.schema, name: otherNode.name },
    )
      .then((r) => {
        if (alive) {
          setTarget(r);
          setTp(r.page);
        }
      })
      .catch(async (e) => {
        if (cdc || e.code !== "NOT_FOUND" || !node || !datasource) {
          if (alive) setError(e.message);
          return;
        }
        try {
          const r = await request<PageResult>(
            `/sync/catalog/${datasource.id}/columns?${qs(tp, ts, tk)}&targetType=${encodeURIComponent(targetDatasource.type)}`,
            "POST",
            { namespace: node.schema, name: node.name },
          );
          if (alive) {
            setTarget(r);
            setTp(r.page);
            setProposed(true);
          }
        } catch (failure) {
          if (alive) setError((failure as Error).message);
        }
      });
    return () => {
      alive = false;
    };
  }, [
    otherNode?.name,
    otherNode?.schema,
    targetDatasource?.id,
    node?.schema,
    node?.name,
    datasource?.id,
    tp,
    ts,
    tk,
    cdc,
  ]);
  function modify(name: string, patch: Partial<ColumnMapping>) {
    const old = columns.find((c) => c.sourceColumn === name);
    const required = cdc && (old?.key || source?.items.some((c) => c.name === name && c.key) || cdcOptions?.keyColumns?.includes(name));
    if (required && patch.ignored) {
      setError("CDC 键列不能移除，请保留源键到目标键的映射");
      return;
    }
    if (old)
      onColumns(
        columns.map((c) => (c.sourceColumn === name ? { ...c, ...patch } : c)),
      );
    else
      onColumns([
        ...columns,
        {
          sourceColumn: name,
          targetColumn: name,
          targetType: "",
          converter: "IDENTITY",
          key: !!required,
          ignored: false,
          ...patch,
        },
      ]);
  }
  function match(name: string, to: EvidenceRow) {
    if (!name) return;
    if (to.mappingError) {
      setError(String(to.mappingError));
      return;
    }
    if (
      columns.some(
        (c) =>
          !c.ignored && c.sourceColumn !== name && c.targetColumn === to.name,
      )
    ) {
      setError("该目标字段已有映射，请先移除原映射");
      return;
    }
    const from = source?.items.find((c) => c.name === name);
    modify(name, {
      targetColumn: to.name,
      targetType: to.type,
      converter: mappedConverter(from?.type ?? "", to.type),
      ignored: false,
    });
    setError("");
    setSelected("");
  }
  return (
    <Overlay onClose={onClose}>
      <div className="v3-mask">
        <section
          className="v3-modal v3-mapping-modal"
          role="dialog"
          aria-modal="true"
          aria-label="字段映射"
        >
          <header>
            <h3>
              字段映射 · {node?.name} → {otherNode?.name}
            </h3>
            <button className="btn" onClick={onClose}>
              完成
            </button>
          </header>
          <div className="v3-body">
            <div className="v3-mapping-toolbar">
              <span>拖拽连线，或点选源字段后选择目标字段</span>
              <div>
                <span className="v3-mapping-count">
                  自定义 {columns.filter((c) => !c.ignored).length}
                </span>
                <span className="v3-mapping-count muted">
                  已移除 {columns.filter((c) => c.ignored).length}
                </span>
              </div>
            </div>
            {cdc && onCdcOptions && <CdcTablePanel value={cdcOptions} sourceType={datasource?.type} onChange={onCdcOptions} />}
            {error && (
              <div role="alert" className="notice danger">
                {error}
              </div>
            )}
            <div className="v3-pair-columns">
              <section>
                <h4>
                  <span className="v3-endpoint-chip">SOURCE</span>
                  源表 · {node?.schema}.{node?.name}
                </h4>
                <input
                  aria-label="源字段检索"
                  placeholder="检索字段"
                  value={sk}
                  onChange={(e) => {
                    setSk(e.target.value);
                    setSp(0);
                  }}
                />
                <div className="v3-field-table-wrap">
                  <table className="v3-field-table">
                    <colgroup>
                      <col style={{ width: 50 }} />
                      <col style={{ width: 150 }} />
                      <col style={{ width: 155 }} />
                      <col style={{ width: 50 }} />
                      <col style={{ width: 50 }} />
                      <col style={{ width: 145 }} />
                    </colgroup>
                    <thead>
                      <tr>
                        <th>迁移</th>
                        <th>字段名称</th>
                        <th>字段类型</th>
                        <th>非空</th>
                        <th>主键</th>
                        <th>目标字段</th>
                      </tr>
                    </thead>
                    <tbody>
                      {source?.items.map((c) => {
                        const m = columns.find(
                          (m) => m.sourceColumn === c.name,
                        );
                        return (
                          <tr
                            key={c.name}
                            className={`v3-field-row ${m?.ignored ? "excluded" : ""} ${selected === c.name ? "selected" : ""}`}
                            draggable={!m?.ignored}
                            onDragStart={(e) => {
                              e.dataTransfer.setData("text/plain", c.name);
                              setSelected(c.name);
                            }}
                            onClick={() => !m?.ignored && setSelected(c.name)}
                          >
                            <td>
                              <input
                                aria-label={`迁移字段 ${c.name}`}
                                type="checkbox"
                                checked={!m?.ignored}
                                disabled={cdc && !!(c.key || m?.key || cdcOptions?.keyColumns?.includes(c.name))}
                                title={cdc && (c.key || m?.key || cdcOptions?.keyColumns?.includes(c.name)) ? "CDC 键列必须保留映射" : undefined}
                                onClick={(e) => e.stopPropagation()}
                                onChange={(e) =>
                                  modify(c.name, { ignored: !e.target.checked })
                                }
                              />
                            </td>
                            <td title={c.name}>
                              <button
                                className="v3-field-name"
                                aria-label={`选择源字段 ${c.name}`}
                                disabled={m?.ignored}
                                onClick={() => setSelected(c.name)}
                              >
                                <span className="v3-drag-grip">⠿</span>
                                {c.name}
                              </button>
                            </td>
                            <td title={c.type}>
                              <code className="v3-type-tag">{c.type}</code>
                            </td>
                            <td>{c.nullable ? "否" : "是"}</td>
                            <td>
                              {c.key ? (
                                <span className="v3-key-tag">PK</span>
                              ) : (
                                "—"
                              )}
                            </td>
                            <td title={m?.targetColumn ?? c.name}>
                              {m?.ignored ? (
                                <span className="small-muted">已移除</span>
                              ) : (
                                <span className="v3-field-match">
                                  → {m?.targetColumn ?? c.name}
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                      {source?.items.length === 0 && (
                        <tr>
                          <td colSpan={6}>没有匹配字段</td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
                <Pager
                  data={source}
                  page={sp}
                  size={ss}
                  onPage={setSp}
                  onSize={setSs}
                />
              </section>
              <section>
                <h4>
                  <span className="v3-endpoint-chip sink">SINK</span>
                  目标表 · {otherNode?.schema}.{otherNode?.name}{" "}
                  {proposed && "· 新建字段预览"}
                </h4>
                <input
                  aria-label="目标字段检索"
                  placeholder="检索字段"
                  value={tk}
                  onChange={(e) => {
                    setTk(e.target.value);
                    setTp(0);
                  }}
                />
                <div className="v3-field-table-wrap">
                  <table className="v3-field-table">
                    <colgroup>
                      <col style={{ width: 34 }} />
                      <col style={{ width: 150 }} />
                      <col style={{ width: 155 }} />
                      <col style={{ width: 50 }} />
                      <col style={{ width: 50 }} />
                      <col style={{ width: 145 }} />
                    </colgroup>
                    <thead>
                      <tr>
                        <th>#</th>
                        <th>字段名称</th>
                        <th>字段类型</th>
                        <th>非空</th>
                        <th>主键</th>
                        <th>来源字段</th>
                      </tr>
                    </thead>
                    <tbody>
                      {target?.items.map((c, i) => {
                        const mapped = columns.find(
                          (m) => !m.ignored && m.targetColumn === c.name,
                        );
                        const excluded = columns.some(
                          (m) => m.sourceColumn === c.name && m.ignored,
                        );
                        return (
                          <tr
                            key={c.name}
                            className={`v3-field-row target ${mapped ? "matched" : ""}`}
                            onDragOver={(e) => e.preventDefault()}
                            onDrop={(e) => {
                              e.preventDefault();
                              match(e.dataTransfer.getData("text/plain"), c);
                            }}
                            onClick={() => match(selected, c)}
                          >
                            <td>{tp * ts + i + 1}</td>
                            <td title={c.name}>
                              <button
                                className="v3-field-name"
                                aria-label={`匹配目标字段 ${c.name}`}
                                onClick={() => match(selected, c)}
                              >
                                {c.name}
                              </button>
                            </td>
                            <td title={c.mappingError ?? c.type}>
                              <code
                                className={`v3-type-tag ${c.mappingError ? "danger" : ""}`}
                              >
                                {c.type}
                              </code>
                            </td>
                            <td>{c.nullable ? "否" : "是"}</td>
                            <td>
                              {c.key ? (
                                <span className="v3-key-tag">PK</span>
                              ) : (
                                "—"
                              )}
                            </td>
                            <td title={mapped?.sourceColumn ?? ""}>
                              <span
                                className={
                                  mapped ? "v3-field-match" : "small-muted"
                                }
                              >
                                {mapped?.sourceColumn ??
                                  (excluded
                                    ? "已移除"
                                    : proposed
                                      ? c.name
                                      : "自动同名")}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                      {target?.items.length === 0 && (
                        <tr>
                          <td colSpan={6}>没有匹配字段</td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
                <Pager
                  data={target}
                  page={tp}
                  size={ts}
                  onPage={setTp}
                  onSize={setTs}
                />
              </section>
            </div>
          </div>
        </section>
      </div>
    </Overlay>
  );
}
