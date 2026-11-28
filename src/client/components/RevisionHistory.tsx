import React, { useEffect, useState } from "react";
import { request, type Revision, type Row } from "../api.ts";
import type { WorkspaceState } from "../useWorkspace.tsx";
import { Empty } from "./shared.tsx";
import { databaseNames, revisionStatusNames } from "../display.ts";

export function RevisionHistory({ state }: { state: WorkspaceState }) {
  const [rows, setRows] = useState<Row[]>([]);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(10);
  const [keyword, setKeyword] = useState("");
  const [total, setTotal] = useState(0);
  const { revision, act, busy } = state;
  async function load(next: number, size = pageSize, kw = keyword) {
    const result = await request<{ items: Row[]; total: number; page: number; pageSize: number }>(
      `/rewrite/revisions?page=${next}&pageSize=${size}${kw ? `&keyword=${encodeURIComponent(kw)}` : ""}`,
    );
    setRows(result.items ?? []);
    setTotal(result.total ?? 0);
    setPage(next);
  }
  useEffect(() => {
    void act(() => load(0));
  }, [revision?.revisionId]);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <article className="panel">
      <div className="cardhead">
        <h3>改写版本与发布历史</h3>
        <button
          className="btn"
          disabled={busy}
          onClick={() => void act(() => load(page))}
        >
          刷新记录
        </button>
      </div>
      <div style={{ display: "flex", gap: 8, margin: "8px 0" }}>
        <input
          placeholder="搜索版本号 / 状态 / 方言"
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void act(() => load(0));
          }}
          style={{ maxWidth: 240 }}
        />
        <select
          value={pageSize}
          onChange={(e) => {
            const size = Number(e.target.value);
            setPageSize(size);
            void act(() => load(0, size));
          }}
        >
          <option value={10}>10 条/页</option>
          <option value={20}>20 条/页</option>
          <option value={50}>50 条/页</option>
        </select>
        <span className="small-muted">共 {total} 条</span>
      </div>
      {rows.length ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>版本</th>
                <th>来源</th>
                <th>状态</th>
                <th>时间（UTC）</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={String(row.revisionId)}>
                  <td>{String(row.revisionId).slice(0, 8)}</td>
                  <td>
                    {databaseNames[String(row.sourceDialect)] ??
                      String(row.sourceDialect)}
                  </td>
                  <td>
                    {revisionStatusNames[String(row.status)] ??
                      String(row.status)}
                  </td>
                  <td>{String(row.createdAt)}</td>
                  <td>
                    <button
                      className="mini-link"
                      disabled={busy}
                      onClick={() =>
                        void act(async () => {
                          const detail = await request<Revision>(
                            `/rewrite/revisions/${encodeURIComponent(String(row.revisionId))}`,
                          );
                          state.setCandidate(detail.candidateSql);
                          state.setRevision(detail);
                          state.setEditBase(detail);
                          state.setTargetDialect(
                            detail.targetDialect ?? "POSTGRESQL",
                          );
                          state.setTargetVersion(detail.targetVersion ?? "16");
                          state.setSourceVersion(detail.sourceVersion ?? "16");
                          state.setParentRevisionId(detail.revisionId);
                          state.setSourceSql(detail.sourceSql ?? "");
                          if (
                            detail.sourceDialect &&
                            detail.sourceDialect !== "UNKNOWN"
                          )
                            state.setDialect(
                              detail.sourceDialect === "HGDB"
                                ? "POSTGRESQL"
                                : detail.sourceDialect,
                            );
                          state.clearPlan();
                          state.setResult(undefined);
                          state.setNotice(
                            detail.sourceStatus === "COLLECTED"
                              ? "已载入历史版本，请复核后重新生成发布计划"
                              : "此旧记录未采集源 SQL，仅恢复目标候选",
                          );
                        })
                      }
                    >
                      打开版本
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty>尚无改写记录</Empty>
      )}
      <div className="actions" style={{ marginTop: 12 }}>
        <button
          className="btn"
          disabled={busy || page === 0}
          onClick={() => void act(() => load(page - 1))}
        >
          上一页
        </button>
        <span className="small-muted pagesize-inline">
          第 {page + 1} / {totalPages} 页 · 每页 {pageSize} 条
        </span>
        <button
          className="btn"
          disabled={busy || page + 1 >= totalPages}
          onClick={() => void act(() => load(page + 1))}
        >
          下一页
        </button>
      </div>
    </article>
  );
}
