/** Display labels only. API values and execution decisions keep their original codes. */
export const databaseNames: Record<string, string> = {
  MYSQL: "MySQL",
  ORACLE: "Oracle",
  SQLSERVER: "SQL Server",
  POSTGRESQL: "PostgreSQL",
  HGDB: "HGDB",
  UNKNOWN: "未采集",
};
/**
 * Fixed categorical colors per database type. Keyed by the API enum, not by the
 * count order, so a type keeps its color when the distribution changes.
 */
export const databaseColors: Record<string, string> = {
  POSTGRESQL: "#f9b98a",
  HGDB: "#f47421",
  MYSQL: "#c2410c",
  ORACLE: "#3d3935",
  SQLSERVER: "#a8a29e",
  UNKNOWN: "#d6d3ce",
};
export const revisionStatusNames: Record<string, string> = {
  SUPPORTED: "改写完成",
  REVIEW_REQUIRED: "待复核",
  MANUAL_REVIEW: "待复核",
  NEED_REVIEW: "已保存",
  PARTIAL_REWRITE: "部分规则未覆盖",
  UNSUPPORTED: "暂不支持",
  TARGET_PARSE_FAILED: "目标语法未通过",
  REWRITE_COMPATIBLE: "候选已生成",
};

/**
 * 时间戳展示：统一成 `yyyy-MM-dd HH:mm:ss`（本地时区）。
 *
 * <p>后端存的是 {@code Instant.now().toString()}，即 UTC 的
 * `2026-11-25T16:40:57.123Z`。直接用 slice(0,19) 会留着中间的 `T`，也不做时区
 * 换算 —— 界面显示的时间比用户墙上的钟早 8 小时，而且看不出这是 UTC。
 *
 * <p>用本地时区格式化的原因：这一列是给人对时间的（"我刚改的那条在哪"），
 * 必须与本机时钟一致；真正的绝对时间点在详情/报告里保留原始 ISO 字符串。
 *
 * <p>不带 `Z`/时区偏移的值按 UTC 处理：后端写入的一律是 `Instant.toString()`，
 * 缺省时区只可能出现在手工造的数据里，按 UTC 解析与真实数据口径一致。
 */
export function formatDateTime(value: string | null | undefined): string {
  if (!value) return "—";
  const text = String(value).trim();
  if (!text) return "—";
  const absolute = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text) ? text : `${text}Z`;
  const at = new Date(absolute);
  // 非法值原样回显，绝不静默换成当前时间或空白，否则排查时看不到坏数据。
  if (Number.isNaN(at.getTime())) return text;
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ` +
    `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`
  );
}
