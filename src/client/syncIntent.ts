/**
 * 同步页「新建任务」→ 后端 SyncIntent 的唯一构造器。
 *
 * 原型界面把用户的选择保存在一组全局变量里（RESOLVE / MODE_PANEL / POLICY），
 * 这里只做一件事：把那些选择翻译成 `POST /sync/plans` 接受的受限 DSL，并给出
 * 一个稳定的签名——签名用于判断「用户改过范围之后，之前冻结的计划已经过期」。
 *
 * 之所以不在组件里就地拼对象：这段逻辑必须能被单测覆盖。同步计划的字段名、
 * 增量起点的时间格式、以及「没有处置的对象不能创建」都是会真实失败的约束，
 * 交给 UI 事件处理函数去验证等于没有验证。
 */
import type { Datasource } from "./api.ts";

/** 与「映射规则」页一致的工作区规则集 id；计划冻结时会固化其当前版本。 */
export const MAPPING_RULE_SET_ID = "workspace-default";

/** 原型 `RESOLVE` 中的一行（由 /sync/object-resolve 的响应映射而来）。 */
export interface ProtoResolveRow {
  src: string;
  tgt: string;
  /** HIT / MISS / DIFF / SKIP / PENDING */
  state: string;
  /** CREATE / MATCH / SKIP，未处置时为空 */
  mode?: string;
}

/** 原型 `POLICY`：逐表增量/CDC 设置。 */
export type ProtoPolicy = Record<
  string,
  {
    incr?: { col?: string; op?: string; val?: string; tz?: string };
    cdc?: { pos?: string };
  }
>;

export interface SyncIntentPayload {
  sourceDatasourceId: string;
  targetDatasourceId: string;
  sourceRevision: number | null;
  targetRevision: number | null;
  mode: string;
  scope: {
    schema: string | null;
    owner: string | null;
    objectTypes: string[];
    includeTables: string[];
  };
  mapping: {
    mappingId: null;
    version: null;
    fields: never[];
    ruleSetId: string | null;
    ruleSetRevision: number | null;
    columns: never[];
  };
  tables: { sourceTable: string; targetTable: string; where: null }[];
  runtime: Record<string, unknown>;
}

export type BuildResult =
  | { ok: true; intent: SyncIntentPayload; signature: string }
  | { ok: false; reason: string };

/**
 * 把界面上可见的「逐表水位 / CDC 位点」翻译成计划策略。
 *
 * <p>原型脚本只把「增量策略」弹窗的保存值写进 POLICY；如果不回读可见控件，
 * 用户改了水位行仍会按默认值冻结计划，执行结果和界面显示对不上。
 */
export function derivePolicyFromForm(
  node: ParentNode | null,
  modePanel: string,
  rows: ProtoResolveRow[],
  existing?: ProtoPolicy,
): ProtoPolicy {
  const policy: ProtoPolicy = { ...(existing ?? {}) };
  const active = rows.filter((row) => row.state !== "SKIP" && row.mode !== "SKIP");
  if (modePanel === "p-incr") {
    // 后端只接受单表条件增量；多表在预检阶段会阻断，这里提前给出可读原因。
    if (active.length !== 1)
      throw new Error("指定条件增量当前只支持单表；请只勾选一张表，或改用异步全量");
    const row = node?.querySelector<HTMLElement>("#wm-rows .wm-row");
    if (row) {
      const col = row.querySelector<HTMLSelectElement>(".wm-col")?.value ?? "";
      const op = row.querySelector<HTMLSelectElement>(".wm-op")?.value ?? ">";
      const val = row.querySelector<HTMLInputElement>(".wm-val")?.value ?? "";
      const tz = row.querySelector<HTMLSelectElement>(".wm-tz")?.value ?? "Asia/Shanghai";
      policy[active[0].src] = {
        ...(policy[active[0].src] ?? {}),
        incr: { col, op, val, tz },
      };
    }
  }
  if (modePanel === "p-cdc" && active[0]) {
    const pos = node?.querySelector<HTMLSelectElement>("#cdc-pos")?.value ?? "";
    policy[active[0].src] = { ...(policy[active[0].src] ?? {}), cdc: { pos } };
  }
  return policy;
}

const MODE_BY_PANEL: Record<string, string> = {
  "p-full": "FULL",
  "p-incr": "CONDITION_INCREMENTAL",
  "p-cdc": "CDC",
};

/** 原型的时间输入允许带秒，后端按 `yyyy-MM-dd HH:mm` 严格解析。 */
export function normalizeStartTime(value: string | undefined): string {
  const text = (value ?? "").trim();
  if (!text) return "";
  const match = text.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/);
  return match ? `${match[1]} ${match[2]}` : text;
}

/** `schema.table` 在原型里可能只写了表名；用源对象的 Schema 补齐，不猜别的库。 */
export function qualify(table: string, fallbackSchema: string): string {
  const text = (table ?? "").trim();
  if (text.includes(".")) return text;
  const schema = fallbackSchema.split(".")[0];
  return schema ? `${schema}.${text}` : text;
}

/**
 * 构造计划请求。
 *
 * 不做“缺什么就猜一个”的补全：目标表没有处置、增量没有游标、时间不合法，一律
 * 返回可直接展示的阻断原因。计划一旦冻结就被哈希绑定，猜出来的字段无法在后续
 * 步骤纠正。
 */
export function buildSyncIntent(input: {
  source: Datasource;
  target: Datasource;
  modePanel: string;
  rows: ProtoResolveRow[];
  policy?: ProtoPolicy;
}): BuildResult {
  const { source, target, modePanel, rows } = input;
  const mode = MODE_BY_PANEL[modePanel];
  if (!mode) return { ok: false, reason: "请选择同步模式" };
  if (!source?.id || !target?.id) return { ok: false, reason: "请先选择源与目标数据源" };
  if (source.id === target.id) return { ok: false, reason: "源与目标不能是同一个数据源" };

  const active = (rows ?? []).filter((row) => row.state !== "SKIP" && row.mode !== "SKIP");
  if (active.length === 0) return { ok: false, reason: "当前范围内没有待迁移的对象" };
  if (active.length > 200) return { ok: false, reason: "单次任务对象数不得超过 200" };

  const fallbackSchema =
    source.type === "MYSQL" || source.type === "ORACLE"
      ? source.databaseName ?? ""
      : "public";

  const tables: SyncIntentPayload["tables"] = [];
  for (const row of active) {
    const targetName = (row.tgt ?? "").trim();
    if (!targetName)
      return {
        ok: false,
        reason: `对象 ${row.src} 尚未处置（未指定目标表），请先在对象对齐里选择新建或匹配`,
      };
    tables.push({
      sourceTable: qualify(row.src, fallbackSchema),
      targetTable: qualify(targetName, fallbackSchema),
      where: null,
    });
  }

  const runtime: Record<string, unknown> = {
    // 计划预检对 splits>1 直接阻断，这里固定单分片，不在 UI 上暗示可以分片。
    splits: 1,
    concurrency: 4,
    batchRows: 2000,
  };

  if (mode === "CONDITION_INCREMENTAL") {
    const first = active[0];
    const incr = input.policy?.[first.src]?.incr;
    const column = (incr?.col ?? "").trim();
    if (!column)
      return {
        ok: false,
        reason: `对象 ${first.src} 未配置增量策略：请在该行打开「增量策略」并选择水位字段`,
      };
    const startTime = normalizeStartTime(incr?.val);
    if (!startTime)
      return { ok: false, reason: "增量起点时间不能为空" };
    const operator = (incr?.op ?? ">").trim();
    if (![">", ">=", "<", "<=", "="].includes(operator))
      return { ok: false, reason: `增量操作符不合法：${operator}` };
    runtime.cursorColumns = [column.split(/\s+/)[0]];
    runtime.operator = operator;
    runtime.startTime = startTime;
    runtime.timezone = (incr?.tz ?? "Asia/Shanghai").trim() || "Asia/Shanghai";
    runtime.incrementalMode = "CONDITION";
  }

  if (mode === "CDC") {
    const pos = input.policy?.[active[0].src]?.cdc?.pos;
    runtime.cdcStart = pos === "CHECKPOINT" ? "CHECKPOINT" : "CURRENT";
  }

  const payload: SyncIntentPayload = {
    sourceDatasourceId: source.id,
    targetDatasourceId: target.id,
    sourceRevision: source.revision ?? null,
    targetRevision: target.revision ?? null,
    mode,
    scope: {
      schema: null,
      owner: null,
      objectTypes: ["TABLE"],
      includeTables: tables.map((table) => table.sourceTable),
    },
    // 引用界面「映射规则」页维护的规则集；不钉版本，由冻结计划解析并固化当时的最新版本。
    // 界面未做逐列编辑时 columns 为空，表示「除规则覆盖外全部按内置默认规则」。
    mapping: {
      mappingId: null,
      version: null,
      fields: [],
      ruleSetId: MAPPING_RULE_SET_ID,
      ruleSetRevision: null,
      columns: [],
    },
    tables,
    runtime,
  };
  return { ok: true, intent: payload, signature: JSON.stringify(payload) };
}