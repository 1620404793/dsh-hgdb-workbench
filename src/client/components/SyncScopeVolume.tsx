/**
 * 范围总量估算：回答「这次要搬多少数据」。
 *
 * 数据全部来自 `/sync/catalog/{id}/tables` 的统计值（`reltuples` / `TABLE_ROWS` /
 * `NUM_ROWS` / `sys.partitions.rows`），**不做精确 COUNT**——精确计数要全表扫描，
 * 百万行的表会让页面卡死。因此每张表都带 `quality`：
 * `ESTIMATED` 表示统计值可用，`UNKNOWN` 表示源库无统计信息（如 Oracle 未收集），
 * 此时不参与求和，并在提示里说明，绝不把未知当成 0。
 */
import React, { useEffect, useMemo, useState } from "react";
import { request } from "../api.ts";

export type VolumeTable = {
  tableId: string;
  namespace: string;
  name: string;
  kind: string;
  estimatedRows: number | null;
  quality: string;
};

type Props = {
  datasourceId: string;
  datasourceRevision: number;
  /** 单行平均宽度（字节）。仅用于量级参考，不同库行头与对齐开销不同。 */
  rowBytes?: number;
};

const PAGE = 100;

export function SyncScopeVolume({
  datasourceId,
  datasourceRevision,
  rowBytes = 210,
}: Props) {
  const [tables, setTables] = useState<VolumeTable[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!datasourceId) {
      setTables([]);
      return;
    }
    let stopped = false;
    setLoading(true);
    setError("");
    const collected: VolumeTable[] = [];
    async function pull(offset: number): Promise<void> {
      const query = new URLSearchParams({
        offset: String(offset),
        limit: String(PAGE),
      });
      const page = await request<{
        items: VolumeTable[];
        hasNext: boolean;
        datasourceRevision: number;
      }>(`/sync/catalog/${encodeURIComponent(datasourceId)}/tables?${query}`);
      if (stopped) return;
      if (page.datasourceRevision !== datasourceRevision)
        throw new Error("数据源版本已变化，请刷新工作台");
      collected.push(...page.items);
      if (page.hasNext && offset < 2000) await pull(offset + PAGE);
    }
    void pull(0)
      .then(() => {
        if (!stopped) setTables(collected);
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
  }, [datasourceId, datasourceRevision]);

  const stats = useMemo(() => {
    const migrate = tables.filter((t) => t.kind !== "VIEW");
    const known = migrate.filter((t) => t.estimatedRows !== null);
    const unknown = migrate.length - known.length;
    const rows = known.reduce((sum, t) => sum + (t.estimatedRows ?? 0), 0);
    // 写入量含索引与回表开销，按 6% 估；只报原始大小会低估目标端占用
    return { objects: migrate.length, rows, unknown, bytes: rows * rowBytes };
  }, [tables, rowBytes]);

  const fmtRows = (n: number) =>
    n >= 1e8
      ? `${(n / 1e8).toFixed(2)} 亿`
      : n >= 1e4
        ? `${(n / 1e4).toFixed(1)} 万`
        : n.toLocaleString("en-US");

  const fmtSize = (bytes: number) => {
    if (!bytes) return "—";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let value = bytes;
    let index = 0;
    while (value >= 1024 && index < units.length - 1) {
      value /= 1024;
      index += 1;
    }
    return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}`;
  };

  if (error)
    return (
      <div className="vol-bar">
        <span className="vol-note">范围估算不可用：{error}</span>
      </div>
    );

  return (
    <div className="vol-bar" aria-label="迁移范围总量估算">
      <div className="vol-i">
        <span className="vol-k">选中对象</span>
        <span className="vol-v">
          {loading ? "…" : `${stats.objects} 张`}
        </span>
      </div>
      <div className="vol-i">
        <span className="vol-k">总行数（估算）</span>
        <span className="vol-v">
          {loading ? "…" : stats.rows ? fmtRows(stats.rows) : "未知"}
        </span>
      </div>
      <div className="vol-i">
        <span className="vol-k">总数据量（估算）</span>
        <span className="vol-v">
          {loading ? "…" : stats.bytes ? fmtSize(stats.bytes) : "—"}
        </span>
      </div>
      <div className="vol-i">
        <span className="vol-k">预计写入量</span>
        <span className="vol-v">
          {loading ? (
            "…"
          ) : stats.bytes ? (
            <>
              {fmtSize(Math.round(stats.bytes * 1.06))}
              <small> 含索引</small>
            </>
          ) : (
            "—"
          )}
        </span>
      </div>
      <div className="vol-note">
        {stats.unknown > 0
          ? `${stats.unknown} 张表无统计信息，未计入；行数取源库统计值`
          : "行数取源库统计值，大小按行宽估算，仅供容量规划"}
      </div>
    </div>
  );
}
