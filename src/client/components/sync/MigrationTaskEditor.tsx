/**
 * 迁移任务编辑器（4 步）。
 *
 * 01 基础信息与数据源（任务名/备注 + 源目标 + 模式/策略）→ 02 迁移范围与目标 Schema →
 * 03 对象清单（同名对象/字段兼容/批量打标）→ 04 确认保存。
 *
 * 保存只写配置；对象清单只读；开始执行由后端再次校验修订号、预检与确认令牌。
 */
import { Inventory, type EvidenceRow } from "./SyncEvidence.tsx";
import React, { useEffect, useRef, useState } from "react";
import { request } from "../../api.ts";
import type { Datasource, Row } from "../../api.ts";
import {
  createTask,
  executeTask,
  getTask,
  precheckTask,
  previewTargetDdl,
  probeCdcReadiness,
  saveTask,
  type CdcReadiness,
  type ColumnMapping,
  type MigrationMode,
  type MigrationScope,
  type MigrationStrategy,
  type MigrationTarget,
  type MigrationTaskConfig,
  type PrecheckResult,
  type TableMapping,
  type TaskDetail,
} from "../../syncClient.ts";
import { MigrationScopePanel } from "./MigrationScopePanel.tsx";
import { MigrationStrategyPanel } from "./MigrationStrategyPanel.tsx";
import { CdcConfigPanel, DEFAULT_CDC, normalizeCdc } from "./CdcConfigPanel.tsx";
import { CdcReadinessDialog } from "./CdcReadinessDialog.tsx";
import type { ActionPatch } from "./TargetPrecheckPanel.tsx";
import {
  mappedConverter,
  mappedTargetType,
  splitQualified,
} from "./mappingTypes.ts";
import {
  boundTargetNamespace,
  targetLockedToSingleNamespace,
  targetTableMismatch,
} from "./targetNamespace.ts";
import type { ScopeKind } from "../../syncClient.ts";

const DEFAULT_SCHEMA: Record<string, string> = {
  POSTGRESQL: "public",
  HGDB: "public",
  ORACLE: "APP",
  MYSQL: "sales",
  SQLSERVER: "dbo",
};

const MODES: { id: MigrationMode; name: string; note: string }[] = [
  {
    id: "FULL",
    name: "异步全量",
    note: "全表数据迁移，按规模自动选择范围或哈希分片",
  },
  {
    id: "CONDITION_INCREMENTAL",
    name: "指定条件增量",
    note: "单次条件筛选，合并更新或追加",
  },
  { id: "CDC", name: "实时 CDC", note: "初始快照与持续日志捕获，按数据库能力开放" },
];

const DEFAULT_STRATEGY: MigrationStrategy = {
  kind: "AUTO",
  shardColumn: null,
  splitSizeRows: 5_000_000,
  splitSizeBytes: 536_870_912,
  maxSplits: 4,
  partitionMode: "PARENT_WHOLE",
};

const DEFAULT_SCOPE: MigrationScope = {
  kind: "SELECTED",
  namespaces: [],
  includeTables: [],
  excludeTables: [],
};

const DEFAULT_TARGET: MigrationTarget = {
  schema: "",
  schemaMapping: {},
  createSchema: false,
  defaultAction: "SKIP_EXISTING",
};

function defaultSchema(type?: string) {
  return DEFAULT_SCHEMA[type ?? "POSTGRESQL"] ?? "public";
}

function boundSchema(datasource?: Datasource) {
  if (!datasource) return "";
  if (datasource.schemaName?.trim()) return datasource.schemaName.trim();
  if (datasource.type === "MYSQL") return datasource.databaseName;
  if (datasource.type === "ORACLE") return datasource.username.toUpperCase();
  return defaultSchema(datasource.type);
}

function emptyConfig(
  source?: Datasource,
  target?: Datasource,
): MigrationTaskConfig {
  return {
    name: "",
    description: "",
    mode: "FULL",
    sourceDatasourceId: source?.id ?? "",
    sourceRevision: source?.revision ?? null,
    targetDatasourceId: target?.id ?? "",
    targetRevision: target?.revision ?? null,
    tables: [],
    runtime: {
      splits: DEFAULT_STRATEGY.maxSplits,
      concurrency: 2,
      batchRows: 2000,
      incrementalMode: null,
      cursorColumns: null,
      operator: ">",
      startTime: null,
      timezone: "Asia/Shanghai",
    },
    cdc: { ...DEFAULT_CDC },
    mapping: {
      ruleSetId: "workspace-default",
      ruleSetRevision: null,
      fields: [],
    },
    scope: { ...DEFAULT_SCOPE },
    strategy: { ...DEFAULT_STRATEGY },
    target: { ...DEFAULT_TARGET, schema: boundSchema(target) },
  };
}

function configOf(
  task: TaskDetail | null,
  sources: Datasource[],
): MigrationTaskConfig {
  if (!task?.config) {
    const source = sources[0];
    const target = sources.find((item) => item.id !== source?.id);
    return emptyConfig(source, target);
  }
  const current = task.config;
  const loadedStrategy = current.strategy ?? { ...DEFAULT_STRATEGY };
  // 自定义分片已下线：历史草稿读入时统一归一为自动分片，避免界面出现不存在的选项。
  const strategy =
    loadedStrategy.kind === "CUSTOM"
      ? { ...loadedStrategy, kind: "AUTO" as const, shardColumn: null }
      : loadedStrategy;
  return {
    ...current,
    tables: (current.tables ?? []).map((table) => ({
      ...table,
      columns: table.columns ?? [],
    })),
    runtime: current.runtime ?? emptyConfig().runtime,
    cdc: normalizeCdc(current.cdc),
    mapping: current.mapping ?? {
      ruleSetId: "workspace-default",
      ruleSetRevision: null,
      fields: [],
    },
    scope: current.scope ?? { ...DEFAULT_SCOPE },
    strategy,
    target: current.target ?? { ...DEFAULT_TARGET },
  };
}

function sameConfig(a: MigrationTaskConfig, b: MigrationTaskConfig) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function statusText(status: string) {
  const map: Record<string, string> = {
    DRAFT: "草稿",
    READY: "预检通过",
    PRECHECK_FAILED: "预检失败",
    QUEUED: "排队",
    RUNNING: "运行中",
    STREAMING: "流式运行",
    VERIFYING: "核验中",
    PAUSED: "已暂停",
    SUCCEEDED: "已完成",
    FAILED: "失败",
    CANCELLED: "已取消",
    UNKNOWN_OUTCOME: "结果待核对",
  };
  return map[status] ?? status;
}

/**
 * 保存中的转圈图标。
 *
 * <p>复用 `keyframes.css` 里已有的 `sy-spin`，不另造动画——同一套节奏，
 * 与工作台其它等待态一致。`currentColor` 让它在主按钮和遮罩上都能自动取前景色。
 */
function Spinner({ size = 14 }: { size?: number }) {
  return (
    <svg
      className="sy-spin"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <circle
        cx="12"
        cy="12"
        r="9"
        stroke="currentColor"
        strokeWidth="2.4"
        opacity=".25"
      />
      <path
        d="M21 12a9 9 0 0 0-9-9"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function MigrationTaskEditor({
  state,
  task,
  onSaved,
  onCancel,
}: {
  state: { sources?: Datasource[] };
  task: TaskDetail | null;
  onSaved: (task: TaskDetail) => void;
  onCancel: () => void;
}) {
  const sources = state.sources ?? [];
  const [config, setConfig] = useState<MigrationTaskConfig>(() =>
    configOf(task, sources),
  );
  const [baseline, setBaseline] = useState<MigrationTaskConfig>(() =>
    configOf(task, sources),
  );
  const [revision, setRevision] = useState(task?.revision ?? 0);
  const [implementedModes, setImplementedModes] = useState<string[]>(["FULL"]);
  useEffect(() => {
    void request<{ implementedModes: string[] }>("/sync/capabilities")
      .then((r) => {
        if (Array.isArray(r.implementedModes))
          setImplementedModes(r.implementedModes);
      })
      .catch(() => {});
  }, []);

  /**
   * 打开一个已存在的 CDC 任务时也探测一次，但只提示不阻断。
   *
   * <p>阻断会让历史任务无法查看和另存；而两端配置可能早已变化，用户仍需要知道
   * 「现在执行会失败」。所以结论只写进提示条，不弹窗、不改模式。
   */
  useEffect(() => {
    if (!task || task.mode !== "CDC") return;
    if (!config.sourceDatasourceId || !config.targetDatasourceId) return;
    let alive = true;
    void probeCdcReadiness({
      sourceDatasourceId: config.sourceDatasourceId,
      targetDatasourceId: config.targetDatasourceId,
      tables: (task.config?.tables ?? []).map((table) => ({
        sourceTable: table.sourceTable,
        targetTable: table.targetTable,
      })),
      cdc: task.config?.cdc ?? null,
    })
      .then((result) => {
        if (!alive || result.ready) return;
        const blocking = result.sides.reduce(
          (sum, side) =>
            sum + side.checks.filter((c) => c.severity === "BLOCKING").length,
          0,
        );
        if (blocking > 0)
          setNotice(
            `该 CDC 任务当前有 ${blocking} 项两端前提未满足，执行前请先处理（点击「实时 CDC」可查看明细）`,
          );
      })
      .catch(() => {
        // 探测不是编辑的前置条件，失败就静默，避免打断已有任务的使用。
      });
    return () => {
      alive = false;
    };
    // 只在打开任务时跑一次；后续配置变化由用户主动点击模式卡触发探测。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task?.taskId]);
  const [taskId, setTaskId] = useState(task?.taskId ?? "");
  const [step, setStep] = useState(1);
  const [volume, setVolume] = useState<EvidenceRow>({});
  const [precheck, setPrecheck] = useState<PrecheckResult | null>(null);
  const [ddlPreview, setDdlPreview] = useState<Row | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyText, setBusyText] = useState("");
  /**
   * 正在保存的显式标记。
   *
   * <p>与 `busy` 分开是因为 `busy` 还被预检、执行、探测共用，而保存需要更长的
   * 生命周期：保存成功后会先显示完成态，延迟一小会儿再返回列表。
   * 单独一个状态才能在「请求已返回」到「视图已切换」之间维持遮罩。
   */
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [confirmExecute, setConfirmExecute] = useState(false);
  /** CDC 能力探测结果；非空即代表探测未通过，弹窗展示。 */
  const [cdcReadiness, setCdcReadiness] = useState<CdcReadiness | null>(null);
  /** CDC 探测进行中，用于禁用模式卡避免重复提交。 */
  const [probing, setProbing] = useState(false);
  /** 02 迁移范围面板注册的整段展开动作；非逐表范围在「下一步」时先展开再进入预检。 */
  const scopeExpandRef = useRef<(() => Promise<number>) | null>(null);
  /**
   * 用户在第 2 步浏览到的 Schema。
   *
   * <p>纯界面状态：第 2 步是条件挂载的，去第 3 步再回来会重新挂载面板，
   * 不带回这个值就会退回配置里的 Schema，用户刚才切到哪就白切了。
   * **不进 config、不进保存载荷**，因此与迁移判定完全无关。
   */
  const [browseNamespace, setBrowseNamespace] = useState("");
  /** 展开是异步的，goStep3 需要在 await 之后读到最新表数。 */
  const tablesCountRef = useRef(0);

  const source = sources.find((item) => item.id === config.sourceDatasourceId);
  const target = sources.find((item) => item.id === config.targetDatasourceId);
  const dirty = !sameConfig(config, baseline);
  /**
   * 展示用的写入 Schema。
   *
   * <p>空字符串是「按源 Schema 同名映射」的合法表达，不能回退成绑定 Schema 再显示，
   * 否则用户看到的是「写入 public」而实际配置是「按源同名」，两处对不上。
   * 只有目标库锁定单命名空间（MySQL / Oracle）时，空值才真的等于绑定值。
   */
  const targetSchema =
    config.target?.schema?.trim() ||
    (target && (target.type === "MYSQL" || target.type === "ORACLE")
      ? boundSchema(target)
      : "") ||
    "按源 Schema 同名映射";

  /**
   * 目标命名空间与目标库类型是否相符。
   *
   * MySQL 只绑一个库、Oracle 的 Schema 即用户，把源端 Schema 名（如 public）写进目标表，
   * 后端执行时必然以 INVALID_ARGUMENT 拒绝。那种报错出现在「执行」按钮上，与用户
   * 当时的操作无关，很难自查。这里在第 2 步就拦住并指出该改成什么。
   */
  const namespaceConflict = (() => {
    if (!target || !targetLockedToSingleNamespace(target)) return null;
    const bound = boundTargetNamespace(target);
    if (!bound) return null;
    const offenders = config.tables
      .map((table) => ({ table, bad: targetTableMismatch(table.targetTable, target) }))
      .filter((entry) => entry.bad);
    if (offenders.length === 0) return null;
    return { expected: bound, count: offenders.length, first: offenders[0].table };
  })();
  tablesCountRef.current = config.tables.length;

  const modeLabel =
    { FULL: "全量迁移", CONDITION_INCREMENTAL: "条件增量", CDC: "实时 CDC" }[
      config.mode
    ] ?? config.mode;

  useEffect(() => {
    // 只在「换目标数据源」时纠正写入 Schema，别在打开任务时按当前值重算。
    //
    // <p>原实现用 `current.target?.schema || boundSchema(target)`，只要 schema 为空就填上
    // 绑定值。但「按源 Schema 同名映射」正是用空字符串表达的合法状态——打开一个这样的
    // 任务，下拉会被强行改成某个具体 Schema，用户再也回不到同名映射。
    if (!target) return;
    setConfig((current) => {
      if (current.targetDatasourceId !== target.id) return current;
      const bound = boundSchema(target);
      // 目标库只能写单一命名空间（MySQL 绑定库 / Oracle 用户）时，空值也必须落成它，
      // 否则后续必被后端拒绝；其余情况保留空值语义。
      const mustBind = target.type === "MYSQL" || target.type === "ORACLE";
      const schema = current.target?.schema ?? "";
      if (schema.trim()) return current;
      if (!mustBind) return current;
      if (!bound) return current;
      return {
        ...current,
        target: { ...(current.target ?? DEFAULT_TARGET), schema: bound },
      };
    });
  }, [target?.id, target?.type]);

  function patch(next: Partial<MigrationTaskConfig>) {
    setConfig((current) => ({ ...current, ...next }));
    setPrecheck(null);
    setDdlPreview(null);
  }

  /**
   * 模式卡点击：CDC 必须先把两端能力探通，其余模式直接切换。
   *
   * <p>为什么不在切换到 CDC 之后再校验：那时配置区已经展开，用户会以为可以继续，
   * 而真正失败要等到预检甚至执行。把探测放在切换之前，失败就不切、不改配置，
   * 用户看到的是「为什么不能选」，而不是「选了之后哪里错了」。
   *
   * <p>探测失败时保持原模式不变，弹窗里给出两端各自的缺失项与修复命令。
   */
  async function chooseMode(modeId: MigrationMode) {
    if (modeId === "CDC") {
      // 没选两端就没法探测；这种情况提示比弹窗更轻，不打断编辑。
      if (!config.sourceDatasourceId || !config.targetDatasourceId) {
        setNotice("请先选择源与目标数据源，再切换到实时 CDC");
        return;
      }
      setProbing(true);
      setError("");
      try {
        const result = await probeCdcReadiness({
          sourceDatasourceId: config.sourceDatasourceId,
          targetDatasourceId: config.targetDatasourceId,
          tables: config.tables.map((table) => ({
            sourceTable: table.sourceTable,
            targetTable: table.targetTable,
          })),
          cdc: config.cdc,
        });
        if (!result.ready) {
          /*
           * 只有环境级阻断才拦住切换。
           *
           * <p>原实现是「探测不过就不许切」，但有两类问题性质完全不同：
           * <ul>
           *   <li>环境级（wal_level 不是 logical、缺复制权限、目标表不存在）：用户在应用内
           *       无论怎么填配置都改不了，拦住是对的，弹窗给命令；
           *   <li>配置级（Publication 还没建、没覆盖）：这正是需要进到 CDC 之后才能处理的，
           *       而且平台会在对象冻结后自动建。拦住它等于把人锁在门口。
           * </ul>
           * 只看有没有「非配置级」的阻断，避免用同一把尺子量两件事。
           */
          const settable = new Set([
            "PG_PUBLICATION_MISSING",
            "PG_PUBLICATION_ABSENT",
            "PG_PUBLICATION_COVERAGE",
          ]);
          const unresolvable = result.sides.some((side) =>
            side.checks.some(
              (c) => c.severity === "BLOCKING" && !settable.has(c.code),
            ),
          );
          if (unresolvable) {
            setCdcReadiness(result);
            return;
          }
          // 仅剩配置级提示：继续切到 CDC，把提示写进通知条而不是拦路。
          setCdcReadiness(null);
          const hints = result.sides
            .flatMap((side) => side.checks)
            .filter((c) => c.severity === "BLOCKING" || c.severity === "WARNING")
            .filter((c) => settable.has(c.code));
          if (hints.length)
            setNotice(
              "已切换到实时 CDC；发布尚待创建，确定对象后由平台自动完成",
            );
        } else {
          setCdcReadiness(null);
        }
      } catch (failure) {
        setError((failure as Error).message);
        return;
      } finally {
        setProbing(false);
      }
    }
    applyMode(modeId);
  }

  /** 真正写入模式及其连带的默认值。CDC 走到这里时已通过能力探测。 */
  function applyMode(modeId: MigrationMode) {
    const previous = config.scope ?? DEFAULT_SCOPE;
    // 换模式时把范围降级为「选择表」，是为了把已展开的逐表清单冻结成显式选择，
    // 否则条件增量再进第 3 步会重新展开、把用户配好的条件冲掉。
    // 但没有已展开的表时降级毫无意义，只会白白丢掉用户选的范围类型（全库/全 Schema），
    // 那种情况下保持原样。
    const freezeAsSelected =
      previous.kind !== "SELECTED" && config.tables.length > 0;
    patch({
      mode: modeId,
      scope: freezeAsSelected
        ? { ...previous, kind: "SELECTED", selectionId: null }
        : { ...previous, selectionId: null },
      target: {
        ...(config.target ?? DEFAULT_TARGET),
        createSchema: modeId === "FULL" && !!config.target?.createSchema,
      },
      tables: config.tables.map((table) => ({
        ...table,
        targetAction:
          modeId === "FULL"
            ? table.targetAction === "MATCH_EXISTING"
              ? "MATCH_EXISTING"
              : "CREATE_NEW"
            : "MATCH_EXISTING",
        writeMode: modeId === "FULL" ? "INSERT" : "UPSERT",
      })),
      runtime: {
        ...config.runtime,
        splits:
          modeId !== "CDC"
            ? config.strategy?.kind === "SINGLE"
              ? 1
              : (config.strategy?.maxSplits ?? 4)
            : 1,
      },
    });
  }

  function patchRuntime(next: Partial<MigrationTaskConfig["runtime"]>) {
    setConfig((current) => ({
      ...current,
      runtime: { ...current.runtime, ...next },
    }));
    setPrecheck(null);
  }

  function patchStrategy(next: Partial<MigrationStrategy>) {
    setConfig((current) => {
      const strategy = { ...(current.strategy ?? DEFAULT_STRATEGY), ...next };
      const splits =
        current.mode !== "CDC"
          ? strategy.kind === "SINGLE"
            ? 1
            : strategy.maxSplits
          : 1;
      return {
        ...current,
        strategy,
        runtime: { ...current.runtime, splits },
      };
    });
    setPrecheck(null);
  }

  function patchTarget(next: Partial<MigrationTarget>) {
    setConfig((current) => ({
      ...current,
      target: { ...(current.target ?? DEFAULT_TARGET), ...next },
      tables:
        next.schema && next.schema !== current.target?.schema
          ? current.tables.map((t) =>
              t.mappingOrigin === "MANUAL" ||
              (!t.mappingOrigin &&
                (t.columns.length > 0 || t.targetAction === "MATCH_EXISTING"))
                ? t
                : {
                    ...t,
                    targetTable: `${next.schema}.${t.targetTable.slice(t.targetTable.lastIndexOf(".") + 1)}`,
                  },
            )
          : current.tables,
    }));
    setPrecheck(null);
  }

  function setTables(tables: TableMapping[]) {
    setConfig((current) => ({
      ...current,
      tables,
      scope: current.scope
        ? {
            ...current.scope,
            includeTables: tables.map((table) => table.sourceTable),
          }
        : current.scope,
    }));
    setPrecheck(null);
  }

  function patchColumns(sourceTable: string, columns: ColumnMapping[]) {
    setConfig((current) => ({
      ...current,
      tables: current.tables.map((table) =>
        table.sourceTable === sourceTable
          ? { ...table, columns, mappingOrigin: "MANUAL" }
          : table,
      ),
    }));
    setPrecheck(null);
  }

  function applyActions(patches: ActionPatch[]) {
    if (patches.length === 0) return;
    const bySource = new Map(
      patches.map((patch) => [patch.sourceTable, patch]),
    );
    setConfig((current) => ({
      ...current,
      tables: current.tables.map((table) => {
        const patch = bySource.get(table.sourceTable);
        return patch
          ? {
              ...table,
              targetTable: patch.targetTable || table.targetTable,
              targetAction: patch.targetAction,
              writeMode: patch.writeMode,
            }
          : table;
      }),
    }));
    setPrecheck(null);
  }

  function enableCreateSchema(enabled: boolean) {
    setConfig((current) => ({
      ...current,
      target: { ...(current.target ?? DEFAULT_TARGET), createSchema: enabled },
      // 新建 Schema 下所有表强制新建；关闭时保持用户已选动作。
      tables: enabled
        ? current.tables.map((table) => ({
            ...table,
            targetAction: "CREATE_NEW" as const,
            writeMode: "INSERT" as const,
          }))
        : current.tables,
    }));
    setPrecheck(null);
  }

  function normalizeColumns() {
    if (!target) return;
    setConfig((current) => ({
      ...current,
      tables: current.tables.map((table) => ({
        ...table,
        columns: table.columns.map((column) => {
          const targetType = mappedTargetType(column.targetType, target.type);
          const converter =
            column.converter === "IDENTITY"
              ? mappedConverter(column.targetType, targetType)
              : column.converter;
          return { ...column, targetType, converter };
        }),
      })),
    }));
    setPrecheck(null);
    setNotice("已按目标方言修正列类型；保存后请重新预检。");
  }

  async function persist(options?: {
    /** 是否在成功后通知父组件。预检等中间步骤不该因此把编辑器卸掉。 */
    notify?: boolean;
  }): Promise<{
    taskId: string;
    revision: number;
  } | null> {
    const notify = options?.notify !== false;
    setBusy(true);
    setBusyText("保存任务配置…");
    setError("");
    setNotice("");
    try {
      const saved = taskId
        ? await saveTask(taskId, revision, config)
        : await createTask(config);
      setTaskId(saved.taskId);
      setRevision(saved.revision);
      const normalized = configOf(saved, sources);
      setConfig(normalized);
      setBaseline(normalized);
      setPrecheck(null);
      setDdlPreview(null);
      if (notify) onSaved(saved);
      return { taskId: saved.taskId, revision: saved.revision };
    } catch (failure) {
      setError((failure as Error).message);
      return null;
    } finally {
      setBusyText("");
      setBusy(false);
    }
  }

  /**
   * 保存任务。
   *
   * <p>三段式，缺一段用户就会看到「点了没反应」或「loading 一闪而过」：
   *  1. 请求期间保持 `saving`，页面盖上遮罩并在按钮上转 spinner；
   *  2. 失败时立刻撤掉遮罩、保留错误信息，让用户看清原因后重试；
   *  3. 成功时先显示完成态（revision），停留一小会儿再返回列表——
   *     否则请求一返回视图就被卸载，成功提示和 loading 都来不及被看见。
   */
  async function save() {
    if (saving) return;
    setSaving(true);
    try {
      const saved = await persist({ notify: false });
      if (!saved) return;
      setNotice(`已保存：revision ${saved.revision}`);
      // 让「已保存」这一帧真正渲染出来，再交给父组件切换视图。
      // 父组件收到回调后只会关闭编辑器并刷新列表，不依赖这里传什么，
      // 因此直接用刚保存的配置构造即可。
      await new Promise((resolve) => setTimeout(resolve, 600));
      onSaved({
        ...(task as TaskDetail),
        taskId: saved.taskId,
        revision: saved.revision,
        config,
      } as TaskDetail);
    } finally {
      setSaving(false);
    }
  }

  async function runPrecheck() {
    // 未修改的已保存任务直接按当前修订预检；有改动才先落盘，避免无意义地抬修订号。
    let precheckId = taskId;
    let precheckRevision = revision;
    if (!precheckId || dirty) {
      const saved = await persist();
      if (!saved) return;
      precheckId = saved.taskId;
      precheckRevision = saved.revision;
    }
    setBusy(true);
    setBusyText(`预检中，正在读取 ${config.tables.length} 个对象的元数据…`);
    try {
      const result = await precheckTask(precheckId, precheckRevision);
      setPrecheck(result);
      setStep(4);
      setNotice(
        result.executable
          ? "预检通过，可以开始执行"
          : "预检存在阻断项，修正后需重新预检",
      );
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusyText("");
      setBusy(false);
    }
  }

  async function runExecute() {
    if (!taskId || !precheck) return;
    setBusy(true);
    setError("");
    try {
      const result = await executeTask(
        taskId,
        revision,
        precheck.precheckId,
        precheck.confirmationToken,
      );
      setNotice(
        `执行已入队：${result.executionId}（${result.status}），可在任务列表查看进度`,
      );
      setConfirmExecute(false);
      setPrecheck(null);
      onSaved(await getTask(taskId));
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function runDdlPreview() {
    if (!source || !target || config.tables.length === 0) {
      setError("请先选择源/目标并至少加入一张表");
      return;
    }
    setBusy(true);
    try {
      setDdlPreview(
        await previewTargetDdl({
          sourceId: source.id,
          targetId: target.id,
          tables: config.tables.map((table) => ({
            sourceTable: table.sourceTable,
            targetTable: table.targetTable,
          })),
          mode: "CREATE_IF_ABSENT",
        }),
      );
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const steps = [
    [1, "基础信息与数据源"],
    [2, "迁移范围"],
    [3, "对象清单"],
    [4, "确认保存"],
  ] as const;

  /**
   * 02 → 03：全库 / 全 Schema 范围在「下一步」时自动展开为逐表映射，
   * 新展开的表全部按「创建新对象」处置；已展开过的表保留用户已改的动作，
   * 展开同时会把不在当前范围内的表剪掉。展开失败（如目录读取失败）留在本步。
   */
  async function goStep3() {
    if (
      config.mode === "CONDITION_INCREMENTAL" &&
      config.tables.some((t) => !t.condition?.field || !t.condition.value)
    ) {
      setError("请为每个对象组配置增量条件");
      return;
    }
    if (config.mode === "CDC" && normalizeCdc(config.cdc).startMode === "LATEST" && !config.cdc?.baselineConfirmed) {
      setError("请确认目标基线，或选择快照并持续同步");
      setStep(1);
      return;
    }
    if (config.scope) {
      const expand = scopeExpandRef.current;
      if (expand) {
        setBusy(true);
        setBusyText("正在展开迁移范围…");
        try {
          const count = await expand();
          if (count === 0) return;
        } finally {
          setBusy(false);
          setBusyText("");
        }
        // 展开后仍为 0 张表（例如库内没有可见表）：留在本步，面板已给出提示。
      }
    }
    setStep(3);
  }

  const stepBlocked =
    (step === 1 &&
      (!config.name.trim() ||
        !config.sourceDatasourceId ||
        !config.targetDatasourceId ||
        (config.mode !== "CDC" && config.sourceDatasourceId === config.targetDatasourceId))) ||
    // 全库 / 全 Schema 在「下一步」时自动展开，不因尚未展开而禁用。
    (step === 2 &&
      (config.scope?.kind ?? "SELECTED") === "SELECTED" &&
      config.tables.length === 0) ||
    // 目标命名空间非法时不允许进入下一步：这类配置执行必然失败。
    (step === 2 && namespaceConflict !== null);

  return (
    <div className="sy-editor">
      {saving && (
        /**
         * 保存遮罩：把整块编辑器盖住，明确「正在写配置、别重复点」。
         *
         * <p>用 `aria-live` 让读屏用户也知道在等待；遮罩本身不拦截键盘（按钮已 disabled），
         * 只做视觉与指针拦截，避免用户在半途改配置造成保存内容与实际不一致。
         */
        <div className="sy-saving" role="status" aria-live="polite">
          <div className="sy-saving-card">
            <Spinner size={20} />
            <div>
              <b>正在保存任务配置…</b>
              <span className="small-muted">
                仅写入配置，不建表、不启动引擎
              </span>
            </div>
          </div>
        </div>
      )}
      <div className="card-h sy-editor-head">
        <div className="sy-editor-title">
          <span className="mark">⇄</span>
          <div>
            <h3>{taskId ? `编辑迁移任务 · r${revision}` : "新建迁移任务"}</h3>
            <div className="sub">
              {dirty ? "有未保存修改" : taskId ? "配置已保存" : "尚未保存"}
            </div>
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <button
            className="btn primary sm"
            onClick={() => void save()}
            disabled={busy || saving || !config.name.trim()}
            aria-busy={saving}
            title="保存任务只写配置，不建表、不启动引擎"
          >
            {saving && <Spinner />}
            {saving ? "保存中…" : "保存任务"}
          </button>
          <button className="btn sm" onClick={onCancel} disabled={busy || saving}>
            返回列表
          </button>
        </div>
      </div>

      {error && (
        <div className="notice danger">
          <div>{error}</div>
        </div>
      )}
      {notice && (
        <div className="notice">
          <div>{notice}</div>
        </div>
      )}

      <div className="wy">
        <div className="wy-steps">
          {steps.map(([number, title]) => (
            <button
              key={number}
              title={title}
              className={`wy-step ${step === number ? "on" : step > number ? "done" : ""}`}
              onClick={() => setStep(number)}
            >
              <span className="n">{step > number ? "✓" : `0${number}`}</span>
              <span className="l">{title}</span>
            </button>
          ))}
        </div>

        <div className="wy-body">
          <div className="wy-main">
            {step === 1 && (
              <div className="card">
                <div className="card-b">
                  <div className="sy-identity">
                    <div className="field sy-identity-name required">
                      <label htmlFor="mtName">任务名称</label>
                      <input
                        id="mtName"
                        autoFocus
                        required
                        value={config.name}
                        maxLength={100}
                        placeholder="例如：订单库全量迁移"
                        onChange={(event) =>
                          patch({ name: event.target.value })
                        }
                      />
                    </div>
                    <div className="field">
                      <label htmlFor="mtDesc">备注</label>
                      <input
                        id="mtDesc"
                        value={config.description ?? ""}
                        maxLength={500}
                        placeholder="可选：迁移目的、窗口或联系人"
                        onChange={(event) =>
                          patch({ description: event.target.value })
                        }
                      />
                    </div>
                  </div>

                  <div className="sect" style={{ marginTop: 16 }}>
                    <div className="sect-h">
                      <span>数据源</span>
                      <span className="sect-n">{config.mode === "CDC" ? "支持同库不同表，目标表不得属于捕获范围" : "源与目标不能是同一个实例"}</span>
                    </div>
                    <div className="grid2">
                      <div className="field">
                        <label htmlFor="mtSource">源数据源实例</label>
                        <select
                          id="mtSource"
                          value={config.sourceDatasourceId}
                          onChange={(event) => {
                            const picked = sources.find(
                              (item) => item.id === event.target.value,
                            );
                            // 浏览位置属于旧源库，换库后必须丢弃。
                            setBrowseNamespace("");
                            patch({
                              sourceDatasourceId: event.target.value,
                              sourceRevision: picked?.revision ?? null,
                              tables: [],
                              // 换源库后旧 Schema 名可能在新库里根本不存在，留着会让
                              // 范围面板的下拉指向不存在的项。namespaces 一并清空，
                              // 由面板按新数据源重新推导。
                              scope: config.scope
                                ? {
                                    ...config.scope,
                                    includeTables: [],
                                    namespaces: [],
                                    selectionId: null,
                                  }
                                : config.scope,
                            });
                          }}
                        >
                          <option value="">请选择</option>
                          {sources.map((item) => (
                            <option key={item.id} value={item.id}>
                              {item.name} · {item.type} · {item.databaseName}
                            </option>
                          ))}
                        </select>
                        <div className="hint">
                          {source
                            ? `${source.type} · ${source.databaseName}`
                            : "选择要读取的实例"}
                        </div>
                      </div>
                      <div className="field">
                        <label htmlFor="mtTarget">目标数据源实例</label>
                        <select
                          id="mtTarget"
                          value={config.targetDatasourceId}
                          onChange={(event) => {
                            const picked = sources.find(
                              (item) => item.id === event.target.value,
                            );
                            patch({
                              targetDatasourceId: event.target.value,
                              targetRevision: picked?.revision ?? null,
                              target: {
                                ...(config.target ?? DEFAULT_TARGET),
                                schema: boundSchema(picked),
                                schemaMapping: {},
                              },
                            });
                          }}
                        >
                          <option value="">请选择</option>
                          {sources.map((item) => (
                            <option key={item.id} value={item.id}>
                              {item.name} · {item.type} · {item.databaseName}
                            </option>
                          ))}
                        </select>
                        <div className="hint">
                          {target
                            ? `写入 Schema：${targetSchema}`
                            : "选择要写入的实例"}
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="sect">
                    <div className="sect-h">
                      <span>同步模式</span>
                      <span className="sect-n">{modeLabel}</span>
                    </div>
                    <div className="modes">
                      {MODES.filter((mode) =>
                        implementedModes.includes(mode.id),
                      ).map((mode) => (
                        <button
                          key={mode.id}
                          className={`mode ${config.mode === mode.id ? "on" : ""}`}
                          disabled={probing && mode.id === "CDC"}
                          onClick={() => void chooseMode(mode.id)}
                        >
                          <div className="h">
                            <span className="nm">{mode.name}</span>
                            {config.mode === mode.id && (
                              <span className="chip brand">当前</span>
                            )}
                            {mode.id === "CDC" && !implementedModes.includes("CDC") && (
                              <span className="chip ghost">待验收</span>
                            )}
                          </div>
                          <div className="ds">{mode.note}</div>
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="sect">
                    <div className="sect-h">
                      <span>迁移策略</span>
                      <span className="sect-n">
                        分片 {config.runtime.splits} · 并发{" "}
                        {config.runtime.concurrency}
                      </span>
                    </div>
                    {config.mode === "FULL" && (
                      <div className="field">
                        <label>目标同名对象</label>
                        <select
                          aria-label="目标同名策略"
                          value={
                            config.target?.defaultAction ?? "SKIP_EXISTING"
                          }
                          onChange={(e) =>
                            patchTarget({
                              defaultAction: e.target
                                .value as MigrationTarget["defaultAction"],
                            })
                          }
                        >
                          <option value="SKIP_EXISTING">同名跳过</option>
                          <option value="DROP_RECREATE">删除重建</option>
                        </select>
                      </div>
                    )}
                    {config.mode === "CDC" ? <CdcConfigPanel value={config.cdc} sourceType={source?.type} runtime={config.runtime} onChange={(cdc) => patch({ cdc })} onRuntime={patchRuntime} /> : <MigrationStrategyPanel
                      mode={config.mode}
                      strategy={config.strategy ?? DEFAULT_STRATEGY}
                      runtime={config.runtime}
                      onStrategy={patchStrategy}
                      onRuntime={patchRuntime}
                    />}
                  </div>
                </div>
                <div className="card-f">
                  <span className="hint">
                    {!config.name.trim()
                      ? "请先填写任务名称"
                      : !config.sourceDatasourceId || !config.targetDatasourceId
                        ? "请选择源与目标数据源实例"
                        : config.mode !== "CDC" && config.sourceDatasourceId ===
                            config.targetDatasourceId
                          ? "源与目标不能是同一个实例"
                          : "保存任务只写配置，不建表、不启动引擎"}
                  </span>
                  <div style={{ display: "flex", gap: 6 }}>
                    <button
                      className="btn"
                      onClick={() => void save()}
                      disabled={busy || !config.name.trim()}
                    >
                      保存任务
                    </button>
                    <button
                      className="btn primary"
                      disabled={stepBlocked}
                      onClick={() => setStep(2)}
                    >
                      下一步
                    </button>
                  </div>
                </div>
              </div>
            )}

            {step === 2 && (
              <div className="card">
                <div className="card-b">
                  {namespaceConflict && (
                    <div className="notice danger" role="alert">
                      <div>
                        <b>目标表命名空间非法</b>
                        <span className="small-muted">
                          {" "}
                          · {namespaceConflict.count} 个对象受影响
                        </span>
                      </div>
                      <p style={{ margin: "6px 0 0" }}>
                        目标库为 {target?.type}，只能写入{" "}
                        <span className="mono">{namespaceConflict.expected}</span>
                        ；当前目标表使用了{" "}
                        <span className="mono">
                          {namespaceConflict.first.targetTable}
                        </span>
                        ，执行时会被拒绝。
                      </p>
                      <button
                        className="btn sm"
                        style={{ marginTop: 8 }}
                        onClick={() =>
                          setConfig((current) => ({
                            ...current,
                            target: {
                              ...(current.target ?? DEFAULT_TARGET),
                              schema: namespaceConflict.expected,
                            },
                            tables: current.tables.map((table) => ({
                              ...table,
                              targetTable: `${namespaceConflict.expected}.${
                                table.targetTable.split(".").pop() ?? ""
                              }`,
                            })),
                          }))
                        }
                      >
                        全部改为 {namespaceConflict.expected}
                      </button>
                    </div>
                  )}
                  <MigrationScopePanel
                    mode={config.mode}
                    source={source}
                    target={target}
                    scope={config.scope ?? DEFAULT_SCOPE}
                    targetConfig={config.target ?? DEFAULT_TARGET}
                    tables={config.tables}
                    onScope={(scope) => patch({ scope })}
                    onTarget={patchTarget}
                    onTables={setTables}
                    onColumns={patchColumns}
                    onCanvasMappings={(mappings) =>
                      // 高级异构对象映射单独存放，不进 config.tables：
                      // 后者是「要迁移哪些对象」，前者是「这些对象怎么对应到目标」。
                      patch({
                        canvasMappings: mappings.map((item) => ({
                          sourceTable: item.sourceTable,
                          targetTable: item.targetTable,
                          columns: item.columns,
                        })),
                      })
                    }
                    expandRef={scopeExpandRef}
                    initialNamespace={browseNamespace}
                    onBrowseNamespace={setBrowseNamespace}
                  />
                </div>
                <div className="card-f">
                  <span className="hint">
                    {config.tables.length === 0
                      ? config.scope?.kind === "SELECTED"
                        ? "至少选择一个迁移对象"
                        : "下一步展开范围，人工映射优先"
                      : `已选择 ${config.tables.length} 张表，下一步做目标对象清单`}
                  </span>
                  <div style={{ display: "flex", gap: 6 }}>
                    <button className="btn" onClick={() => setStep(1)}>
                      ← 上一步
                    </button>
                    <button
                      className="btn primary"
                      disabled={stepBlocked || busy}
                      onClick={() => void goStep3()}
                    >
                      下一步
                    </button>
                  </div>
                </div>
              </div>
            )}

            {step === 3 && (
              <div className="card">
                <div className="card-h">对象清单</div>
                <div className="card-b">
                  <Inventory config={config} onSummary={setVolume} />
                </div>
                <div className="card-f">
                  <span className="hint">
                    {config.mode === "CONDITION_INCREMENTAL"
                      ? "行数按条件统计，执行前会重新核验。"
                      : config.mode === "CDC" ? "快照规模为估算，日志捕获状态以运行详情为准。" : "规模为统计估计；执行时核验对象写入安全。"}
                  </span>
                  <div className="v3-actions">
                    <button className="btn" onClick={() => setStep(2)}>
                      上一步
                    </button>
                    <button className="btn primary" onClick={() => setStep(4)}>
                      下一步
                    </button>
                  </div>
                </div>
              </div>
            )}
            {step === 4 && (
              <div className="card">
                <div className="card-h">确认保存</div>
                <div className="card-b">
                  <div className="grid3">
                    {[
                      ["任务名称", config.name],
                      ["迁移方向", `${source?.type} → ${target?.type}`],
                      ["对象数", volume.objects ?? config.tables.length],
                      ["预计总行数", volume.estimatedRows ?? "—"],
                      ["预计大小（字节）", volume.estimatedBytes ?? "—"],
                      [
                        "未知行数 / 大小的对象",
                        `${volume.unknownRows ?? "—"} / ${volume.unknownBytes ?? "—"}`,
                      ],
                      ["并发线程", config.runtime.concurrency],
                      [config.mode === "CDC" ? "快照分片行数" : "最大分片", config.mode === "CDC" ? normalizeCdc(config.cdc).snapshotSplitSize ?? "—" : config.runtime.splits],
                      ["批写行数", config.runtime.batchRows],
                      ["目标 Schema", targetSchema],
                      [
                        config.mode !== "FULL"
                          ? "目标处理"
                          : "同名策略",
                        config.mode !== "FULL"
                          ? "写入已有表"
                          : config.target?.defaultAction === "DROP_RECREATE"
                            ? "删除重建"
                            : "同名跳过",
                      ],
                      ["读取一致性", config.mode === "CDC" ? "快照与日志衔接" : "BEST_EFFORT"],
                      ...(config.mode === "CDC" ? [["启动方式", normalizeCdc(config.cdc).startMode === "INITIAL" ? "快照并持续同步" : "仅追踪新变更"], ["检查点间隔", `${Number(normalizeCdc(config.cdc).checkpointIntervalMs) / 1000} 秒`], ["结构变更", "目标结构单独维护"]] : []),
                    ].map(([label, value]) => (
                      <div className="v3-metric" key={label}>
                        <span>{label}</span>
                        <b>{value}</b>
                      </div>
                    ))}
                  </div>
                </div>
                <div className="card-f">
                  <span className="hint">
                    保存后返回任务列表，点击执行启动迁移。
                  </span>
                  <div className="v3-actions">
                    <button className="btn" onClick={() => setStep(3)}>
                      上一步
                    </button>
                    <button
                      className="btn primary"
                      disabled={busy || saving}
                      aria-busy={saving}
                      onClick={() => void save()}
                    >
                      {saving && <Spinner />}
                      {saving ? "保存中…" : "确认保存"}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {cdcReadiness && (
        <CdcReadinessDialog
          result={cdcReadiness}
          busy={probing}
          onClose={() => setCdcReadiness(null)}
          onRecheck={() => void chooseMode("CDC")}
        />
      )}
      {confirmExecute && precheck && (
        <div className="sy-confirm" role="dialog" aria-modal="true">
          <div className="sy-confirm-card">
            <h4>确认开始迁移执行</h4>
            <p>
              将为任务 {taskId.slice(0, 14)}… 创建新的执行记录，配置快照不可变。
              预检通过不等于真实数据校验通过；执行结果以目标回执与报告为准。
            </p>
            <div className="sy-confirm-f">
              <button className="btn" onClick={() => setConfirmExecute(false)}>
                取消
              </button>
              <button
                className="btn primary"
                disabled={busy}
                onClick={() => void runExecute()}
              >
                确认并执行
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export { statusText };
