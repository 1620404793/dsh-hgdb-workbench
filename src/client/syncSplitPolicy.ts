/**
 * 分片策略的纯逻辑，独立成模块以便测试与复用。
 *
 * <p>SeaTunnel JDBC 的 `partition_column` 只能对单个数值/时间列做区间切分，内部会包装成
 * `SELECT * FROM (query) st_jdbc_splitter WHERE col >= ? AND col <= ?`。所以分片键必须按对象
 * 逐个选择，不能全局指定；也不能用 ctid / rowid / %%LOCKRES%% 这类物理行标识，它们会被当成
 * 普通列名而失败。
 *
 * <p>选择顺序与后端 `probeShardPlan` 保持一致：
 * 单列数值/时间主键 → 单列唯一索引 → 单列普通索引 → 降级单 reader。
 * 多列主键、字符串主键和没有可用列的表不做区间分片。
 */

/** 每片目标行数。与后端 `limits.splitSizeRows` 一致。 */
export const ROWS_PER_SHARD = 5_000_000;

/** SeaTunnel 区间分片可用的列类型分类。 */
export type ShardColumnKind = "NUMBER" | "TIME" | "OTHER";

/** 只有数值和时间列能生成稳定的区间边界。 */
export function isShardableKind(kind: ShardColumnKind): boolean {
  return kind === "NUMBER" || kind === "TIME";
}

/**
 * 分片数按「该表自己的行数」算，不按整个范围算。
 * 范围 229 万行由 4 张表组成时，给只有 8 千行的表分 4 片毫无意义。
 *
 * 行数未知或为 0 时不分片，避免用估算值伪造并行度。
 */
export function shardCountFor(
  rows: number | null,
  maxShards: number,
  rowsPerShard: number = ROWS_PER_SHARD,
): number {
  const limit = Math.max(1, maxShards);
  const size = Math.max(1, rowsPerShard);
  if (rows === null || rows <= 0 || rows <= size) return 1;
  return Math.max(1, Math.min(Math.ceil(rows / size), limit));
}
