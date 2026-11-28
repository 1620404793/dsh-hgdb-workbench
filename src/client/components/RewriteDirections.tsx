import React, { useEffect, useState } from "react";
import { request, type RewriteDirection } from "../api.ts";
import type { WorkspaceState } from "../useWorkspace.tsx";
const names: Record<string, string> = {
  MYSQL: "MySQL",
  ORACLE: "Oracle",
  SQLSERVER: "SQL Server",
  POSTGRESQL: "PostgreSQL",
};
/** Reads actual server registration instead of inferring coverage from dropdown choices. */
export function RewriteDirections({ state }: { state: WorkspaceState }) {
  const [rows, setRows] = useState<RewriteDirection[]>([]);
  useEffect(() => {
    void state.act(async () =>
      setRows(await request<RewriteDirection[]>("/rewrite/directions")),
    );
  }, []);
  const different = rows.filter((row) => row.heterogeneous);
  return (
    <article>
      <details>
        <summary>
          转换范围 ·{" "}
          {different.length
            ? `${different.length} 个异构方向，另含同库校验`
            : "正在读取实际支持方向"}
        </summary>
        <p className="small-muted">
          支持已建模的表、索引、约束、常见增删改查、部分内置函数、单表达式标量函数、普通视图和非递归查询。Oracle、SQL
          Server 与 PostgreSQL
          之间可转换有界序列定义。过程、触发器等复杂语法仍需逐项补充；四库执行结果尚未验证。
        </p>
        {rows.length ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>源库</th>
                  <th>目标库</th>
                  <th>当前能力</th>
                  <th>数据库验证</th>
                </tr>
              </thead>
              <tbody>
                {different.map((row) => (
                  <tr key={row.sourceDialect + row.targetDialect}>
                    <td>{names[row.sourceDialect]}</td>
                    <td>{names[row.targetDialect]}</td>
                    <td>
                      表 / 索引 / 约束 / 查询 / 函数 / 视图
                      {row.features.includes("BOUNDED_NATIVE_SEQUENCE")
                        ? " / 序列"
                        : ""}
                    </td>
                    <td>
                      {row.semanticValidation === "NOT_RUN"
                        ? "未验证"
                        : row.semanticValidation}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="small-muted">
            未获取到转换能力，请刷新或检查本地服务。
          </p>
        )}
      </details>
    </article>
  );
}
