import type { MigrationScope, TableMapping } from "../../syncClient.ts";

/**
 * 编辑任务时「当前正在浏览哪个 Schema」的回显口径。
 *
 * 职责边界：**只决定下拉框显示什么、按哪个 Schema 拉列表**，不参与任何保存与执行判定。
 * 这一点很关键——后端 `SyncSelectionService.resolve` 会严格比对
 * `scope.namespaces` 与范围快照里的原始值，回显时若顺手改写配置就会让
 * 历史任务保存直接抛 `SELECTION_STALE`。所以这里全部是只读推导。
 *
 * 优先级（越靠前越可信）：
 *  1. `scope.namespaces[0]`：SCHEMAS 范围本就只记这一项；SELECTED 在旧版本里
 *     也会写，但存在 `[]` 与 `null` 两种历史形态，因此不能独占。
 *  2. 已选表的前缀：SELECTED 模式下最直接的证据。真实库里 65 个 SELECTED 任务
 *     有 11 个 `namespaces` 是空数组，只能靠这条兜底。
 *  3. 数据源绑定 Schema：新建任务、或范围为空时的默认落点。
 */

/** 从 `scope.namespaces` 取第一个非空值。 */
function firstNamespace(scope?: MigrationScope | null): string {
  const list = scope?.namespaces;
  if (!Array.isArray(list)) return "";
  for (const name of list) {
    if (typeof name === "string" && name.trim()) return name.trim();
  }
  return "";
}

/** 从已选表名里取第一个 `schema.table` 的 schema 部分。 */
function firstTableNamespace(tables: TableMapping[]): string {
  for (const table of tables) {
    const full = table?.sourceTable;
    if (typeof full !== "string") continue;
    const dot = full.indexOf(".");
    if (dot > 0) {
      const name = full.slice(0, dot).trim();
      if (name) return name;
    }
  }
  return "";
}

/**
 * 在候选列表里按「先精确、后忽略大小写」匹配出一个真实存在的 Schema。
 *
 * <p>为什么要容错：Oracle 的 Schema 即用户名，`fallbackNamespace` 走的是
 * `username.toUpperCase()`，而目录接口回传的大小写不一定一致。严格包含判断失败时
 * 会直接落到 `values[0]`，用户看到的是「随便一个 Schema」，比稳定错在默认值更难排查。
 */
export function matchNamespace(
  wanted: string,
  available: string[],
): string {
  const target = wanted.trim();
  if (!target) return "";
  if (available.includes(target)) return target;
  const lower = target.toLowerCase();
  return available.find((name) => name.toLowerCase() === lower) ?? "";
}

/**
 * 推导编辑回显时应选中的 Schema。
 *
 * @param scope   任务配置里的迁移范围
 * @param tables  任务配置里的对象清单
 * @param available 目录接口返回的真实 Schema 列表
 * @param fallback 数据源绑定 Schema（新建任务的默认值）
 * @returns 已存在于 `available` 的 Schema；列表尚未加载时返回推导值本身
 */
export function resolveBrowsingNamespace(
  scope: MigrationScope | null | undefined,
  tables: TableMapping[],
  available: string[],
  fallback: string,
): string {
  // SELECTED 模式先看已选表：用户勾了哪张表，就说明他在哪个 Schema 里操作。
  // scope.namespaces 在该模式下只是「顺带记录过」的附属信息——历史数据里既可能
  // 是空数组，也可能是切过 Schema 后残留的旧值，可信度低于实际勾选结果。
  const byTable = firstTableNamespace(tables);
  const byScope = firstNamespace(scope);
  const ordered =
    scope?.kind === "SELECTED" ? [byTable, byScope] : [byScope, byTable];

  const candidates = [...ordered, fallback].filter(Boolean);

  for (const candidate of candidates) {
    const hit = matchNamespace(candidate, available);
    if (hit) return hit;
  }
  // 目录为空（还没加载完，或该库确实没有可见 Schema）：回第一个候选，
  // 保证下拉框至少显示用户上次的选择，而不是闪一下又跳走。
  if (available.length > 0) return available[0];
  return candidates[0] ?? fallback;
}