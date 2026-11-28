import React from "react";
import type { Row } from "../api.ts";
function pretty(value: unknown): string {
  return JSON.stringify(value, null, 2);
}
export function Empty({ children }: { children: React.ReactNode }) {
  return <div className="hgdb-empty">{children}</div>;
}
export function Result({ value }: { value: unknown }) {
  return value ? (
    <details open className="hgdb-result">
      <summary>结果详情</summary>
      <pre>{pretty(value)}</pre>
    </details>
  ) : null;
}
export function Table({
  rows,
  keys,
}: {
  rows: Row[];
  keys: [string, string][];
}) {
  return rows.length ? (
    <div className="hgdb-scroll">
      <table>
        <thead>
          <tr>
            {keys.map(([key, label]) => (
              <th key={key}>{label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index}>
              {keys.map(([key]) => (
                <td key={key}>{String(row[key] ?? "—")}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  ) : (
    <Empty>暂无记录</Empty>
  );
}
export function MiniTrend({ samples }: { samples: Row[] }) {
  const values = [...samples]
    .reverse()
    .filter((row) => row.quality === "VALID")
    .map((row) => Number(row.connections))
    .filter(Number.isFinite);
  if (!values.length)
    return <Empty>尚无有效的连接采样；请先配置数据源并采集</Empty>;
  const max = Math.max(...values, 1);
  const points = values
    .map(
      (v, i) =>
        `${20 + (i * 760) / Math.max(values.length - 1, 1)},${160 - (v / max) * 130}`,
    )
    .join(" ");
  return (
    <figure>
      <figcaption>连接数趋势 · 最近 {values.length} 个有效采样</figcaption>
      <svg role="img" aria-label="真实连接数采样趋势" viewBox="0 0 800 185">
        <line x1="20" y1="160" x2="780" y2="160" stroke="#e5e7eb" />
        <polyline
          points={points}
          fill="none"
          stroke="#f47421"
          strokeWidth="2.5"
        />
        {values.map((v, i) => (
          <circle
            key={i}
            cx={20 + (i * 760) / Math.max(values.length - 1, 1)}
            cy={160 - (v / max) * 130}
            r="3"
            fill="#f47421"
          >
            <title>{v} 个连接</title>
          </circle>
        ))}
      </svg>
    </figure>
  );
}
