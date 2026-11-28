import type { Datasource } from "../../api.ts";

/**
 * 目标端的 namespace 口径。
 *
 * 各数据库对「表属于哪个命名空间」的定义不同，把源端的 Schema 名直接搬到目标端
 * 往往非法：
 *  - MySQL 的表只能属于数据源绑定的那个库（`databaseName`），换库即跨实例，
 *    后端 `SyncTableCatalogService.snapshot` 会直接拒绝；
 *  - Oracle 的 Schema 就是用户，大写名才有意义；
 *  - SQL Server 默认 `dbo`，PostgreSQL/HGDB 默认 `public`。
 *
 * 这个函数是**唯一**判定入口：所有生成 `targetTable` 的地方都必须经过它，
 * 否则就会出现「界面看着正常、点执行才报 INVALID_ARGUMENT」的配置。
 */

export const DEFAULT_NAMESPACE: Record<string, string> = {
  POSTGRESQL: "public",
  HGDB: "public",
  ORACLE: "APP",
  MYSQL: "sales",
  SQLSERVER: "dbo",
};

/** 目标库的绑定命名空间；MySQL 与 Oracle 由数据源自身决定，无法自选。 */
export function boundTargetNamespace(target?: Datasource): string {
  if (!target) return "";
  // 显式绑定的 schemaName 优先（MySQL 若配了 schemaName 也以它为准）。
  if (target.schemaName?.trim()) return target.schemaName.trim();
  if (target.type === "MYSQL") return target.databaseName;
  if (target.type === "ORACLE") return target.username?.toUpperCase() ?? "";
  return DEFAULT_NAMESPACE[target.type] ?? "public";
}

/**
 * 目标库是否只允许单一命名空间。MySQL 的表物理上属于某个库，
 * 数据源只绑定一个库，因此不允许映射到别的库名；Oracle 同理由用户名决定。
 */
export function targetLockedToSingleNamespace(target?: Datasource): boolean {
  return target?.type === "MYSQL" || target?.type === "ORACLE";
}

/**
 * 解析写进 `targetTable` 的 namespace。
 *
 * 优先级：显式 schemaMapping → 目标 Schema → 目标库默认。
 * **关键**：对 MySQL 这类「锁定单库」的目标，源 Schema 名绝不能作为兜底——
 * 那正是 `public.xxx` 落到 MySQL 的成因。
 */
export function resolveTargetNamespace(
  sourceNamespace: string,
  targetSchema: string | undefined,
  schemaMapping: Record<string, string> | undefined,
  target?: Datasource,
): string {
  const bound = boundTargetNamespace(target);
  const locked = targetLockedToSingleNamespace(target);

  const explicit = schemaMapping?.[sourceNamespace]?.trim();
  if (explicit) return locked ? bound || explicit : explicit;

  // 用户显式选的目标 Schema 也要过类型校验：MySQL 选了别的库依然非法。
  const chosen = targetSchema?.trim();
  if (chosen) return locked ? bound || chosen : chosen;

  if (bound) return bound;
  // 只有在目标库类型未知时才退回源 Schema 名（例如纯前端预览、尚未选目标）。
  return sourceNamespace;
}

/**
 * 目标表名是否与目标库类型相符。用于保存前的本地提示，
 * 避免用户把一个必然失败的配置提交上去。
 */
export function targetTableMismatch(
  targetTable: string,
  target?: Datasource,
): { expected: string; actual: string } | null {
  if (!target || !targetLockedToSingleNamespace(target)) return null;
  const bound = boundTargetNamespace(target);
  if (!bound) return null;
  const dot = targetTable.lastIndexOf(".");
  const actual = dot > 0 ? targetTable.slice(0, dot) : "";
  if (!actual || actual === bound) return null;
  return { expected: bound, actual };
}