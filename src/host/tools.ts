import type { Context } from "@deepseek-ai/cordis";
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { ParameterSchemaSpec } from "@deepseek-ai/dsh-tools";
import type {} from "./index.ts";
import z from "@deepseek-ai/schemastery";

/**
 * Lossless JSON value as the harness `defineTool` output contract spells it.
 *
 * <p>Declared locally because `@deepseek-ai/dsh-tools` does not re-export the
 * underlying `JsonValue` alias; structural equality is what the tool registry
 * actually checks, so a local alias cannot drift from it.
 */
type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export const inject = ["tools", "hgdbGateway"];

/**
 * Capability switches, one per Agent preset.
 *
 * <p>Every switch only turns on **read-only** Java routes. There is deliberately
 * no switch for a mutating route: tool dispatch has no approval seam and the
 * gateway only checks `owner`, so a write tool would let a preset bypass the
 * workbench approval the product requires. Adding one is a product decision,
 * not a configuration flag.
 */
export const Config = z.object({
  monitor: z.boolean().default(false),
  inspection: z.boolean().default(false),
  sync: z.boolean().default(false),
  rewrite: z.boolean().default(false),
});

/** Java identifiers: UUIDs plus the `task-`/`exec-`/`precheck-` prefixes. */
const IDENTIFIER = /^[a-zA-Z0-9-]{1,64}$/;
/** Only the three page sizes the backend accepts; anything else is a 400 at the boundary. */
const PAGE_SIZES = new Set(["10", "20", "50"]);
/** Cap on rendered JSON so one oversized page cannot exhaust the model context. */
const RENDER_LIMIT = 20_000;

/** One bounded read-only capability: wording, schema, and how to reach Java. */
interface ReadCapability {
  /** Model-facing tool name; never shown in the business UI. */
  name: string;
  description: string;
  parameters: unknown;
  /** Business wording for the pending UI card. */
  title: string;
  method: "GET" | "POST";
  /** Build the gateway path from validated arguments. */
  path: (args: Record<string, unknown>) => string;
  /** Optional request body for read-shaped POST routes. */
  body?: (args: Record<string, unknown>) => unknown;
  /** Argument guard that must reject before any transport happens. */
  check?: (args: Record<string, unknown>) => void;
}

function identify(value: unknown, label: string): string {
  const text = typeof value === "string" ? value : "";
  if (!IDENTIFIER.test(text)) throw new Error(`Invalid ${label} identifier`);
  return text;
}

function pageSize(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const text = String(value);
  if (!PAGE_SIZES.has(text))
    throw new Error("pageSize only supports 10, 20 or 50");
  return text;
}

function query(pairs: Record<string, unknown>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(pairs))
    if (value !== undefined && value !== null && value !== "")
      search.set(key, String(value));
  const text = search.toString();
  return text ? `?${text}` : "";
}

/** Pretty JSON truncated at the render cap, so a large page stays readable. */
function boundedJson(value: JsonValue): string {
  let text: string;
  try {
    text = JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > RENDER_LIMIT
    ? `${text.slice(0, RENDER_LIMIT)}\n…（已截断，原始长度 ${text.length}）`
    : text;
}

/**
 * Separate the platform envelope from a bare payload without hiding failures.
 *
 * <p>Tools return `data` rather than the whole envelope so the model reads the
 * payload directly; the stable `code` still decides success, because a 200 with
 * a business code must not be reported as a value.
 *
 * <p>The body came from `JSON.parse`, so its `data` is lossless JSON by
 * construction — the declared tool output can therefore be the raw payload
 * instead of a re-encoded string.
 */
function parseEnvelope(text: string): {
  code?: string;
  message?: string;
  data: JsonValue;
} {
  try {
    const parsed = JSON.parse(text) as JsonValue;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const envelope = parsed as {
        code?: JsonValue;
        message?: JsonValue;
        data?: JsonValue;
      };
      if ("code" in envelope)
        return {
          code: String(envelope.code),
          message:
            typeof envelope.message === "string" ? envelope.message : undefined,
          data: envelope.data ?? null,
        };
    }
    return { data: parsed };
  } catch {
    // A non-JSON body cannot carry a platform code; the caller reports the raw text.
    return { data: text };
  }
}

/** Exposes bounded read-only database capabilities inside each DSH preset. */
export function apply(
  ctx: Context,
  config: {
    monitor?: boolean;
    inspection?: boolean;
    sync?: boolean;
    rewrite?: boolean;
  } = {},
): void {
  // ── shared read surface, mounted for every preset ──────────────────────────
  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: "hgdb_database_version",
          description:
            "Read the real database product version for an already configured datasource. Performs a live connection test; it records the test timestamp and outcome on that datasource but executes no user SQL.",
          parameters: {
            datasourceId: {
              type: "string",
              required: true,
              description: "An existing authorized datasource identifier.",
            },
          },
          output: {
            schema: { type: "string" },
            render: (_args, value) => [{ type: "text", text: value }],
          },
          async execute(args) {
            if (!/^[a-zA-Z0-9-]{1,64}$/.test(args.datasourceId))
              throw new Error("Invalid datasource identifier");
            const response = await ctx.hgdbGateway.request(
              "POST",
              `/api/v1/datasources/${args.datasourceId}/test`,
              "{}",
            );
            const text = await response.text();
            if (!response.ok) throw new Error(text);
            return text;
          },
          presentCall: (args) => ({
            card: "generic",
            title: "查询数据库版本",
            kind: "other",
            rawInput: args.datasourceId,
          }),
        }),
      ),
    "hgdb: read-only database capability",
  );

  register(
    ctx,
    {
      name: "hgdb_datasources",
      description:
        "List the configured datasources with their type, environment, read-only flag and revision. Credentials are never returned. Every other capability takes one of these ids.",
      parameters: {},
      title: "查看已配置数据库",
      method: "GET",
      path: () => "/api/v1/datasources",
    },
    "hgdb: datasource inventory",
  );

  // ── Monitor Agent ──────────────────────────────────────────────────────────
  if (config.monitor) {
    register(
      ctx,
      {
        name: "hgdb_monitor_summary",
        description:
          "Latest real monitoring sample per governed instance. Empty when no sample exists yet. Metrics are only collected for PostgreSQL/HGDB; other types report quality UNSUPPORTED, so do not infer numbers for them.",
        parameters: {},
        title: "读取各实例最新监控样本",
        method: "GET",
        path: () => "/api/v1/monitor/summary",
      },
      "hgdb: monitor summary",
    );

    register(
      ctx,
      {
        name: "hgdb_monitor_history",
        description:
          "Stored monitoring samples for one instance over a window. Reads persisted samples only and never triggers a new collection.",
        parameters: {
          datasourceId: {
            type: "string",
            required: true,
            description: "Configured datasource id.",
          },
          range: {
            type: "string",
            enum: ["15m", "1h", "6h", "24h", "7d"],
            description: "Window preset; defaults to 1h.",
          },
        },
        title: "读取负载与连接趋势",
        method: "GET",
        path: (args) =>
          `/api/v1/monitor/${identify(args.datasourceId, "datasource")}/history${query(
            { range: args.range ?? "1h" },
          )}`,
      },
      "hgdb: monitor history",
    );

    register(
      ctx,
      {
        name: "hgdb_monitor_aas",
        description:
          "Average active sessions by wait category for one instance, bucketed for the requested window. Stored samples only.",
        parameters: {
          datasourceId: {
            type: "string",
            required: true,
            description: "Configured datasource id.",
          },
          range: {
            type: "string",
            enum: ["15m", "1h", "6h", "24h", "7d"],
            description: "Window preset; defaults to 1h.",
          },
        },
        title: "读取活动会话画像",
        method: "GET",
        path: (args) =>
          `/api/v1/monitor/${identify(args.datasourceId, "datasource")}/aas${query(
            { range: args.range ?? "1h" },
          )}`,
      },
      "hgdb: activity profile",
    );

    register(
      ctx,
      {
        name: "hgdb_monitor_rollups",
        description:
          "Hourly rollups for ranges longer than raw sample retention. Needed for multi-day trends because raw samples are kept about three days.",
        parameters: {
          datasourceId: {
            type: "string",
            required: true,
            description: "Configured datasource id.",
          },
          days: {
            type: "integer",
            description: "Span in days, clamped to 1-365; defaults to 7.",
          },
        },
        title: "读取长周期趋势",
        method: "GET",
        path: (args) =>
          `/api/v1/monitor/${identify(args.datasourceId, "datasource")}/rollups${query(
            { days: args.days },
          )}`,
      },
      "hgdb: monitor rollups",
    );

    register(
      ctx,
      {
        name: "hgdb_monitor_host",
        description:
          "Host level metrics (CPU, memory, disk) for one instance. Returns UNCONFIGURED with a reason when no SSH collector is configured, and never a substitute value.",
        parameters: {
          datasourceId: {
            type: "string",
            required: true,
            description: "Configured datasource id.",
          },
        },
        title: "读取主机资源指标",
        method: "GET",
        path: (args) =>
          `/api/v1/monitor/${identify(args.datasourceId, "datasource")}/host`,
      },
      "hgdb: host metrics",
    );

    register(
      ctx,
      {
        name: "hgdb_monitor_alert_levels",
        description:
          "Current value against threshold for each alert rule, projected from the latest stored sample. Read-only: it does not fire, acknowledge or silence an alert.",
        parameters: {
          datasourceId: {
            type: "string",
            required: true,
            description: "Configured datasource id.",
          },
        },
        title: "读取告警阈值水位",
        method: "GET",
        path: (args) =>
          `/api/v1/monitor/${identify(args.datasourceId, "datasource")}/alert-levels`,
      },
      "hgdb: alert levels",
    );

    register(
      ctx,
      {
        name: "hgdb_alerts",
        description:
          "Open and recently resolved alert events, newest first. Read-only: acknowledging or silencing happens in the workbench.",
        parameters: {
          datasourceId: { type: "string", description: "Optional datasource filter." },
          level: {
            type: "string",
            description: "Optional level filter, e.g. critical or warn.",
          },
          status: {
            type: "string",
            description: "Optional status filter, e.g. OPEN or RESOLVED.",
          },
          limit: {
            type: "integer",
            description: "Row cap, 1-500; defaults to the server value.",
          },
        },
        title: "查看告警事件",
        method: "GET",
        path: (args) =>
          `/api/v1/alerts${query({
            datasourceId: args.datasourceId,
            level: args.level,
            status: args.status,
            limit: args.limit,
          })}`,
      },
      "hgdb: alert events",
    );

    register(
      ctx,
      {
        name: "hgdb_alert_timeline",
        description:
          "Daily alert counts grouped by level over a window, for trend explanation.",
        parameters: {
          datasourceId: { type: "string", description: "Optional datasource filter." },
          days: { type: "integer", description: "Span in days, 1-90; defaults to 7." },
        },
        title: "查看告警时间线",
        method: "GET",
        path: (args) =>
          `/api/v1/alerts/timeline${query({
            datasourceId: args.datasourceId,
            days: args.days,
          })}`,
      },
      "hgdb: alert timeline",
    );

    register(
      ctx,
      {
        name: "hgdb_backups",
        description:
          "Recent logical backup execution records for one datasource. Records what the operator registered; the platform does not run backups itself.",
        parameters: {
          datasourceId: {
            type: "string",
            required: true,
            description: "Configured datasource id.",
          },
          days: { type: "integer", description: "Look-back window in days; defaults to 7." },
        },
        title: "查看备份执行记录",
        method: "GET",
        path: (args) =>
          `/api/v1/backups${query({
            datasourceId: identify(args.datasourceId, "datasource"),
            days: args.days,
          })}`,
      },
      "hgdb: backup records",
    );
  }

  // ── Inspection Agent ───────────────────────────────────────────────────────
  if (config.inspection) {
    register(
      ctx,
      {
        name: "hgdb_inspection_reports",
        description:
          "One page of inspection reports for an instance. Each row carries the full evidence payload, so no separate detail call is needed. Inspection runs on the platform schedule; no manual trigger endpoint exists.",
        parameters: {
          datasourceId: { type: "string", description: "Optional datasource filter." },
          status: {
            type: "string",
            enum: ["DONE", "FAILED"],
            description: "Optional status filter.",
          },
          page: { type: "integer", description: "Zero-based page index; defaults to 0." },
          pageSize: {
            type: "string",
            enum: ["10", "20", "50"],
            description: "Rows per page; defaults to 10.",
          },
        },
        title: "查看巡检报告",
        method: "GET",
        path: (args) =>
          `/api/v1/inspection/reports${query({
            datasourceId: args.datasourceId,
            status: args.status,
            page: args.page ?? 0,
            pageSize: pageSize(args.pageSize) ?? "10",
          })}`,
        check: (args) => {
          pageSize(args.pageSize);
        },
      },
      "hgdb: inspection reports",
    );

    register(
      ctx,
      {
        name: "hgdb_governed_instances",
        description:
          "Which instances the platform governs and each one's monitoring and inspection switches, plus the active collection configuration. Explains why an instance has no report.",
        parameters: {},
        title: "查看纳管实例与巡检开关",
        method: "GET",
        path: () => "/api/v1/settings/instances",
      },
      "hgdb: governed instances",
    );
  }

  // ── Sync Agent ─────────────────────────────────────────────────────────────
  if (config.sync) {
    register(
      ctx,
      {
        name: "hgdb_sync_capabilities",
        description:
          "The only trustworthy statement of what this deployment can execute: engine readiness, implemented versus blocked modes, split and table limits, plus each direction's verification status. Quote it instead of guessing.",
        parameters: {},
        title: "读取迁移引擎与模式能力",
        method: "GET",
        path: () => "/api/v1/sync/capabilities",
      },
      "hgdb: sync capabilities",
    );

    register(
      ctx,
      {
        name: "hgdb_sync_summary",
        description:
          "Migration overview: host runtime facts plus task counts, results and type distribution.",
        parameters: {},
        title: "查看迁移概览",
        method: "GET",
        path: () => "/api/v1/sync/summary",
      },
      "hgdb: sync summary",
    );

    register(
      ctx,
      {
        name: "hgdb_sync_tasks",
        description:
          "One page of migration tasks with status, phase and allowed actions. Read-only: creating, executing, pausing or cancelling is not available to the agent.",
        parameters: {
          page: { type: "integer", description: "Zero-based page index; defaults to 0." },
          pageSize: {
            type: "string",
            enum: ["10", "20", "50"],
            description: "Rows per page; defaults to 10.",
          },
          keyword: { type: "string", description: "Optional name or id filter." },
          status: { type: "string", description: "Optional status filter." },
        },
        title: "查看迁移任务",
        method: "GET",
        path: (args) =>
          `/api/v1/sync/tasks${query({
            page: args.page ?? 0,
            pageSize: pageSize(args.pageSize) ?? "10",
            keyword: args.keyword,
            status: args.status,
          })}`,
        check: (args) => {
          pageSize(args.pageSize);
        },
      },
      "hgdb: sync tasks",
    );

    register(
      ctx,
      {
        name: "hgdb_sync_task",
        description:
          "One migration task's configuration, status, and the actions it blocks with their reasons.",
        parameters: {
          taskId: { type: "string", required: true, description: "Migration task id." },
        },
        title: "查看迁移任务详情",
        method: "GET",
        path: (args) => `/api/v1/sync/tasks/${identify(args.taskId, "task")}`,
      },
      "hgdb: sync task detail",
    );

    register(
      ctx,
      {
        name: "hgdb_sync_executions",
        description: "Execution history for one migration task, newest first.",
        parameters: {
          taskId: { type: "string", required: true, description: "Migration task id." },
          page: { type: "integer", description: "Zero-based page index; defaults to 0." },
          pageSize: {
            type: "string",
            enum: ["10", "20", "50"],
            description: "Rows per page; defaults to 10.",
          },
        },
        title: "查看执行记录",
        method: "GET",
        path: (args) =>
          `/api/v1/sync/tasks/${identify(
            args.taskId,
            "task",
          )}/executions${query({
            page: args.page ?? 0,
            pageSize: pageSize(args.pageSize) ?? "10",
          })}`,
        check: (args) => {
          pageSize(args.pageSize);
        },
      },
      "hgdb: sync executions",
    );

    register(
      ctx,
      {
        name: "hgdb_sync_execution",
        description:
          "One execution snapshot: phase, attempt, result code and result message.",
        parameters: {
          taskId: { type: "string", required: true, description: "Migration task id." },
          executionId: { type: "string", required: true, description: "Execution id." },
        },
        title: "查看单次执行详情",
        method: "GET",
        path: (args) =>
          `/api/v1/sync/tasks/${identify(args.taskId, "task")}/executions/${identify(
            args.executionId,
            "execution",
          )}`,
      },
      "hgdb: sync execution detail",
    );

    register(
      ctx,
      {
        name: "hgdb_sync_execution_report",
        description:
          "Per-execution report built only from the execution snapshot, table results, verification evidence and target acknowledgements.",
        parameters: {
          taskId: { type: "string", required: true, description: "Migration task id." },
          executionId: { type: "string", required: true, description: "Execution id." },
        },
        title: "查看执行报告",
        method: "GET",
        path: (args) =>
          `/api/v1/sync/tasks/${identify(
            args.taskId,
            "task",
          )}/executions/${identify(args.executionId, "execution")}/report`,
      },
      "hgdb: sync execution report",
    );

    register(
      ctx,
      {
        name: "hgdb_sync_progress",
        description:
          "Live progress counters and statistics for one execution. Poll this; the agent cannot subscribe to the server event stream.",
        parameters: {
          taskId: { type: "string", required: true, description: "Migration task id." },
          executionId: { type: "string", required: true, description: "Execution id." },
        },
        title: "查看执行进度",
        method: "GET",
        path: (args) =>
          `/api/v1/sync/tasks/${identify(
            args.taskId,
            "task",
          )}/executions/${identify(args.executionId, "execution")}/progress`,
      },
      "hgdb: sync progress",
    );

    register(
      ctx,
      {
        name: "hgdb_sync_scope_expand",
        description:
          "Expand a read scope (whole database, selected schemas or selected tables) into the concrete table list. Read-only analysis; it creates no task.",
        parameters: {
          datasourceId: {
            type: "string",
            required: true,
            description: "Source datasource id.",
          },
          scope: {
            type: "string",
            description:
              "Scope kind as accepted by the workbench, e.g. ALL, SCHEMA or TABLE.",
          },
          namespaces: {
            type: "array",
            items: { type: "string" },
            description: "Schema names for a schema scope.",
          },
          includeTables: {
            type: "array",
            items: { type: "string" },
            description: "Explicit table names for a table scope.",
          },
          excludeTables: {
            type: "array",
            items: { type: "string" },
            description: "Tables to exclude from the expanded set.",
          },
        },
        title: "展开迁移范围",
        method: "POST",
        path: () => "/api/v1/sync/scope/expand",
        body: (args) => ({
          datasourceId: identify(args.datasourceId, "datasource"),
          scope: args.scope,
          namespaces: args.namespaces,
          includeTables: args.includeTables,
          excludeTables: args.excludeTables,
        }),
      },
      "hgdb: scope expansion",
    );

    register(
      ctx,
      {
        name: "hgdb_sync_target_analysis",
        description:
          "Read-only target precheck: target schema presence, same-named objects and column compatibility for the given table pairs. Never creates, drops or alters anything.",
        parameters: {
          sourceDatasourceId: {
            type: "string",
            required: true,
            description: "Source datasource id.",
          },
          targetDatasourceId: {
            type: "string",
            required: true,
            description: "Target datasource id.",
          },
          mode: {
            type: "string",
            description: "Migration mode under evaluation, e.g. FULL or CDC.",
          },
          targetSchema: { type: "string", description: "Target schema to analyse." },
          createSchema: {
            type: "boolean",
            description:
              "Whether the plan intends to create the schema; the analysis itself is read-only either way.",
          },
          tables: {
            type: "array",
            required: true,
            items: {
              type: "object",
              additionalProperties: true,
              properties: {
                sourceTable: { type: "string" },
                targetTable: { type: "string" },
              },
            },
            description: "Source to target table pairs.",
          },
        },
        title: "预检目标端对象与列兼容性",
        method: "POST",
        path: () => "/api/v1/sync/target-analysis",
        body: (args) => ({
          sourceDatasourceId: identify(args.sourceDatasourceId, "datasource"),
          targetDatasourceId: identify(args.targetDatasourceId, "datasource"),
          mode: args.mode,
          targetSchema: args.targetSchema,
          tables: args.tables,
          createSchema: args.createSchema,
        }),
      },
      "hgdb: target analysis",
    );

    register(
      ctx,
      {
        name: "hgdb_sync_object_resolve",
        description:
          "Object alignment between source and target: whether a same-named object exists and how it is classified (HIT, MISS, COLUMN_MISMATCH, UNKNOWN). Read-only; it creates and drops nothing.",
        parameters: {
          sourceId: { type: "string", required: true, description: "Source datasource id." },
          targetId: { type: "string", required: true, description: "Target datasource id." },
          state: {
            type: "string",
            enum: ["HIT", "MISS", "COLUMN_MISMATCH", "UNKNOWN"],
            description: "Optional server-side state filter.",
          },
          tables: {
            type: "array",
            required: true,
            items: {
              type: "object",
              additionalProperties: true,
              properties: {
                sourceTable: { type: "string" },
                targetTable: { type: "string" },
                where: { type: "string" },
              },
            },
            description: "Table pairs to resolve.",
          },
        },
        title: "分析源目标对象对齐",
        method: "POST",
        path: () => "/api/v1/sync/object-resolve",
        body: (args) => ({
          sourceId: identify(args.sourceId, "datasource"),
          targetId: identify(args.targetId, "datasource"),
          tables: args.tables,
          state: args.state,
        }),
      },
      "hgdb: object alignment",
    );

    register(
      ctx,
      {
        name: "hgdb_sync_target_ddl_preview",
        description:
          "Read-only target DDL preview: the CREATE and DROP statements a migration would need, plus risk notes. Returns executed=false and never creates or overwrites a table.",
        parameters: {
          sourceId: { type: "string", required: true, description: "Source datasource id." },
          targetId: { type: "string", required: true, description: "Target datasource id." },
          mode: {
            type: "string",
            enum: ["CREATE_IF_ABSENT", "OVERWRITE"],
            description: "Previewed strategy; still a preview only.",
          },
          tables: {
            type: "array",
            required: true,
            items: {
              type: "object",
              additionalProperties: true,
              properties: {
                sourceTable: { type: "string" },
                targetTable: { type: "string" },
              },
            },
            description: "Table pairs to preview.",
          },
        },
        title: "预览目标端建表语句",
        method: "POST",
        path: () => "/api/v1/sync/target-ddl/preview",
        body: (args) => ({
          sourceId: identify(args.sourceId, "datasource"),
          targetId: identify(args.targetId, "datasource"),
          mode: args.mode ?? "CREATE_IF_ABSENT",
          tables: args.tables,
        }),
      },
      "hgdb: target DDL preview",
    );

    register(
      ctx,
      {
        name: "hgdb_sync_catalog_namespaces",
        description: "Namespaces (databases or schemas) readable on one datasource.",
        parameters: {
          datasourceId: {
            type: "string",
            required: true,
            description: "Configured datasource id.",
          },
        },
        title: "查看源库命名空间",
        method: "GET",
        path: (args) =>
          `/api/v1/sync/catalog/${identify(args.datasourceId, "datasource")}/namespaces`,
      },
      "hgdb: catalog namespaces",
    );

    register(
      ctx,
      {
        name: "hgdb_sync_catalog_tables",
        description:
          "One page of tables in a namespace with estimated row and size facts, so a migration scope can be reasoned about without touching data.",
        parameters: {
          datasourceId: {
            type: "string",
            required: true,
            description: "Configured datasource id.",
          },
          namespace: { type: "string", description: "Namespace to list." },
          keyword: { type: "string", description: "Optional table name filter." },
          kind: { type: "string", description: "Optional object kind filter." },
          page: { type: "integer", description: "Zero-based page index; defaults to 0." },
          pageSize: {
            type: "string",
            enum: ["10", "20", "50"],
            description: "Rows per page; defaults to 10.",
          },
        },
        title: "查看源库表清单",
        method: "GET",
        path: (args) =>
          `/api/v1/sync/catalog/${identify(
            args.datasourceId,
            "datasource",
          )}/tables${query({
            namespace: args.namespace,
            keyword: args.keyword,
            kind: args.kind,
            page: args.page ?? 0,
            pageSize: pageSize(args.pageSize) ?? "10",
          })}`,
        check: (args) => {
          pageSize(args.pageSize);
        },
      },
      "hgdb: catalog tables",
    );

    register(
      ctx,
      {
        name: "hgdb_sync_mapping_defaults",
        description:
          "Default field-role mapping rules, so a proposed mapping is compared against the platform's own defaults instead of being invented.",
        parameters: {},
        title: "查看字段映射默认规则",
        method: "GET",
        path: () => "/api/v1/sync/mapping-defaults",
      },
      "hgdb: mapping defaults",
    );
  }

  // ── SQL Rewrite Agent ──────────────────────────────────────────────────────
  if (config.rewrite) registerRewrite(ctx);
}

/** Register one bounded read capability through the shared transport shape. */
function register(ctx: Context, spec: ReadCapability, label: string): void {
  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: spec.name,
          description: spec.description,
          parameters: spec.parameters as ParameterSchemaSpec,
          output: {
            // Unconstrained JSON: pages differ per route, and the renderer keeps
            // the shape visible instead of flattening it into a string.
            schema: { type: "json" as const },
            render: (_args, value) => [
              { type: "text", text: boundedJson(value) },
            ],
          },
          async execute(args) {
            const values = args as unknown as Record<string, unknown>;
            spec.check?.(values);
            const body = spec.body?.(values);
            const response = await ctx.hgdbGateway.request(
              spec.method,
              spec.path(values),
              body === undefined ? undefined : JSON.stringify(body),
            );
            const text = await response.text();
            const parsed = parseEnvelope(text);
            if (!response.ok)
              throw new Error(parsed.message ?? text);
            if (parsed.code !== undefined && parsed.code !== "OK")
              throw new Error(parsed.message ?? parsed.code);
            return parsed.data;
          },
          presentCall: () => ({
            card: "generic",
            title: spec.title,
            kind: "other",
          }),
        }),
      ),
    label,
  );
}

/**
 * Bounded SQL/DDL rewrite analysis, plus the read-only evidence surface around it.
 *
 * <p>Every route here either saves an immutable candidate or reads stored
 * evidence. None of them connects to a database, approves, deploys or executes
 * SQL, and none of them accepts an `approved`/`role` style field from the model.
 */
function registerRewrite(ctx: Context): void {
  const output = {
    schema: { type: "string" as const },
    render: (_args: unknown, value: string) => [
      { type: "text" as const, text: value },
    ],
  };

  async function invoke(
    method: string,
    path: string,
    body?: unknown,
    key?: string,
  ) {
    const response = await ctx.hgdbGateway.request(
      method,
      path,
      body === undefined ? undefined : JSON.stringify(body),
      key,
    );
    const value = await response.text();
    if (!response.ok) throw new Error(value);
    return value;
  }

  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: "hgdb_rewrite_analyze",
          description:
            "Analyze one provided SQL/DDL script between MYSQL, ORACLE, SQLSERVER, POSTGRESQL. Saves an immutable candidate and evidence. Never connects, approves, deploys or executes SQL. Unsupported attributes are blocked; semanticValidation remains NOT_RUN.",
          parameters: {
            requestKey: {
              type: "string",
              description:
                "Stable request UUID; reuse exactly when retrying this analysis.",
            },
            targetSchema: {
              type: "string",
              description:
                "Optional explicit target namespace. Do not guess a database/schema mapping.",
            },
            sourceDialect: {
              type: "string",
              required: true,
              description: "MYSQL, ORACLE, SQLSERVER or POSTGRESQL.",
            },
            targetDialect: {
              type: "string",
              required: true,
              description: "MYSQL, ORACLE, SQLSERVER or POSTGRESQL.",
            },
            sourceVersion: {
              type: "string",
              required: true,
              description: "Explicit numeric source version.",
            },
            targetVersion: {
              type: "string",
              required: true,
              description: "Explicit numeric target version.",
            },
            sql: {
              type: "string",
              required: true,
              description:
                "User-provided SQL/DDL, 1-200000 characters. No credentials.",
            },
          },
          output,
          async execute(args) {
            const allowed = ["MYSQL", "ORACLE", "SQLSERVER", "POSTGRESQL"];
            if (
              !allowed.includes(args.sourceDialect) ||
              !allowed.includes(args.targetDialect) ||
              !args.sql.trim() ||
              args.sql.length > 200000
            )
              throw new Error("Invalid dialect or SQL length");
            const response = await ctx.hgdbGateway.request(
              "POST",
              "/api/v1/rewrite/analyze",
              JSON.stringify({
                sourceDialect: args.sourceDialect,
                targetDialect: args.targetDialect,
                sourceVersion: args.sourceVersion,
                targetVersion: args.targetVersion,
                targetSchema: args.targetSchema,
                sql: args.sql,
                objectType: "AUTO",
              }),
              args.requestKey ?? crypto.randomUUID(),
            );
            const value = await response.text();
            if (!response.ok) throw new Error(value);
            return value;
          },
          presentCall: () => ({
            card: "generic",
            title: "分析四库 SQL 改写候选",
            kind: "other",
          }),
        }),
      ),
    "hgdb: bounded rewrite analysis",
  );

  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: "hgdb_rewrite_directions",
          description:
            "Discover registered concrete SQL rewrite subclasses and their bounded features for source and target dialects. A registered direction is not proof of database semantic equivalence.",
          parameters: {},
          output,
          execute: () => invoke("GET", "/api/v1/rewrite/directions"),
          presentCall: () => ({
            card: "generic",
            title: "查询数据库转换范围",
            kind: "other",
          }),
        }),
      ),
    "hgdb: rewrite direction discovery",
  );

  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: "hgdb_rewrite_batch",
          description:
            "Analyze 1-20 user-provided SQL/DDL items via the source/target concrete Java rewriter. Related tables must be in one item. Saves per-item evidence and failures. Never collects, connects, approves, deploys or executes database SQL.",
          parameters: {
            sourceDialect: {
              type: "string",
              enum: ["MYSQL", "ORACLE", "SQLSERVER", "POSTGRESQL"],
              required: true,
            },
            targetDialect: {
              type: "string",
              enum: ["MYSQL", "ORACLE", "SQLSERVER", "POSTGRESQL"],
              required: true,
            },
            sourceVersion: { type: "string", required: true },
            targetVersion: { type: "string", required: true },
            targetSchema: { type: "string" },
            requestKey: {
              type: "string",
              description: "Stable request UUID, reuse on retry.",
            },
            items: {
              type: "array",
              required: true,
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  key: { type: "string", required: true },
                  sql: { type: "string", required: true },
                },
              },
            },
          },
          output,
          execute(args) {
            if (
              args.items.length < 1 ||
              args.items.length > 20 ||
              args.items.reduce((n, i) => n + i.sql.length, 0) > 500000
            )
              throw new Error("Batch size exceeds bounds");
            const { requestKey, ...body } = args;
            return invoke(
              "POST",
              "/api/v1/rewrite/tasks",
              body,
              requestKey ?? crypto.randomUUID(),
            );
          },
          presentCall: () => ({
            card: "generic",
            title: "批量分析 SQL 改写",
            kind: "other",
          }),
        }),
      ),
    "hgdb: bounded rewrite batch",
  );

  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: "hgdb_rewrite_revision",
          description:
            "Read an existing immutable SQL rewrite revision, original source, actual chosen engine and its rule set. Does not execute SQL.",
          parameters: { revisionId: { type: "string", required: true } },
          output,
          execute(args) {
            if (!/^[a-zA-Z0-9-]{1,64}$/.test(args.revisionId))
              throw new Error("Invalid revision identifier");
            return invoke("GET", `/api/v1/rewrite/revisions/${args.revisionId}`);
          },
          presentCall: () => ({
            card: "generic",
            title: "查看 SQL 改写证据",
            kind: "other",
          }),
        }),
      ),
    "hgdb: immutable revision evidence",
  );

  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: "hgdb_rewrite_validate",
          description:
            "Reparse a stored revision using its target dialect; returns targetParse plus semanticValidation NOT_RUN. Does not connect to a database, approve or execute SQL.",
          parameters: { revisionId: { type: "string", required: true } },
          output,
          execute(args) {
            if (!/^[a-zA-Z0-9-]{1,64}$/.test(args.revisionId))
              throw new Error("Invalid revision identifier");
            return invoke(
              "POST",
              `/api/v1/rewrite/revisions/${args.revisionId}/validate`,
              {},
            );
          },
          presentCall: () => ({
            card: "generic",
            title: "复核目标 SQL 语法",
            kind: "other",
          }),
        }),
      ),
    "hgdb: target syntax validation",
  );

  // ── manual correction of a candidate ───────────────────────────────────────
  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: "hgdb_rewrite_revise",
          description:
            "Save a manually corrected candidate SQL as a NEW immutable revision of an existing one, after the target dialect accepts it. Use this after analysis or validation reported target syntax problems, or when a rule hit says the conversion needs human review. The server re-parses the supplied SQL against the target dialect and rejects it with the diagnostics when it still does not parse; DROP/ALTER/session-control statements are refused. Requires the parent revision's exact sha256 (from the analysis or revision read) as a concurrency guard. The new revision carries no rule hits and no structural proof, and semanticValidation stays NOT_RUN, so a correction never inherits the parent's evidence. Does not connect to a database, approve or execute SQL.",
          parameters: {
            revisionId: {
              type: "string",
              required: true,
              description:
                "Parent revision whose candidate is being corrected. Its target dialect decides how the new SQL is parsed.",
            },
            expectedParentHash: {
              type: "string",
              required: true,
              description:
                "The parent revision's sha256 exactly as read. A mismatch is rejected as STALE_REVISION instead of overwriting a newer candidate.",
            },
            sql: {
              type: "string",
              required: true,
              description:
                "The corrected SQL/DDL, 1-200000 characters. Only CREATE/SELECT/INSERT/UPDATE/DELETE statements are accepted.",
            },
            requestKey: {
              type: "string",
              description:
                "Stable request UUID; reuse exactly when retrying this correction.",
            },
          },
          output,
          async execute(args) {
            if (!/^[a-zA-Z0-9-]{1,64}$/.test(args.revisionId))
              throw new Error("Invalid revision identifier");
            if (!args.expectedParentHash.trim())
              throw new Error("expectedParentHash is required");
            if (!args.sql.trim() || args.sql.length > 200000)
              throw new Error("Invalid SQL length");
            return invoke(
              "POST",
              `/api/v1/rewrite/revisions/${args.revisionId}/edit`,
              { sql: args.sql, expectedParentHash: args.expectedParentHash },
              args.requestKey ?? crypto.randomUUID(),
            );
          },
          presentCall: () => ({
            card: "generic",
            title: "保存人工修正后的候选 SQL",
            kind: "other",
          }),
        }),
      ),
    "hgdb: manual candidate correction",
  );

  // ── read-only evidence around the rewrite pipeline ─────────────────────────
  register(
    ctx,
    {
      name: "hgdb_rewrite_rules",
      description:
        "Search the rewrite rule catalogue: rule id, version, title, risk, and the validation each rule requires.",
      parameters: {
        query: { type: "string", description: "Optional id or title filter." },
      },
      title: "查询改写规则库",
      method: "GET",
      path: (args) => `/api/v1/rewrite/rules${query({ query: args.query })}`,
    },
    "hgdb: rewrite rules",
  );

  register(
    ctx,
    {
      name: "hgdb_rewrite_history",
      description:
        "One page of stored rewrite revisions, newest first, so a follow-up answer can cite real revision ids instead of a guess.",
      parameters: {
        page: { type: "integer", description: "Zero-based page index; defaults to 0." },
        pageSize: {
          type: "string",
          enum: ["10", "20", "50"],
          description: "Rows per page; defaults to 10.",
        },
      },
      title: "查看改写历史",
      method: "GET",
      path: (args) =>
        `/api/v1/rewrite/revisions${query({
          page: args.page ?? 0,
          pageSize: pageSize(args.pageSize) ?? "10",
        })}`,
      check: (args) => {
        pageSize(args.pageSize);
      },
    },
    "hgdb: rewrite history",
  );

  register(
    ctx,
    {
      name: "hgdb_rewrite_task_objects",
      description:
        "Per-object rows of one batch rewrite report: state, diagnostics, and the candidate attached to each object.",
      parameters: {
        taskId: { type: "string", required: true, description: "Batch rewrite task id." },
        page: { type: "integer", description: "Zero-based page index; defaults to 0." },
        pageSize: {
          type: "string",
          enum: ["10", "20", "50"],
          description: "Rows per page; defaults to 10.",
        },
        keyword: { type: "string", description: "Optional object name filter." },
        state: { type: "string", description: "Optional per-object state filter." },
      },
      title: "查看批量改写对象结果",
      method: "GET",
      path: (args) =>
        `/api/v1/rewrite/tasks/${identify(args.taskId, "task")}/objects${query({
          page: args.page ?? 0,
          pageSize: pageSize(args.pageSize) ?? "10",
          keyword: args.keyword,
          state: args.state,
        })}`,
      check: (args) => {
        pageSize(args.pageSize);
      },
    },
    "hgdb: rewrite task objects",
  );

  register(
    ctx,
    {
      name: "hgdb_rewrite_database_tasks",
      description:
        "Database-sourced batch rewrite tasks with their status and result counts.",
      parameters: {
        page: { type: "integer", description: "Zero-based page index; defaults to 0." },
        pageSize: {
          type: "string",
          enum: ["10", "20", "50"],
          description: "Rows per page; defaults to 10.",
        },
        status: { type: "string", description: "Optional status filter." },
        keyword: { type: "string", description: "Optional keyword filter." },
      },
      title: "查看数据库批量改写任务",
      method: "GET",
      path: (args) =>
        `/api/v1/rewrite/tasks/database${query({
          page: args.page ?? 0,
          pageSize: pageSize(args.pageSize) ?? "10",
          status: args.status,
          keyword: args.keyword,
        })}`,
      check: (args) => {
        pageSize(args.pageSize);
      },
    },
    "hgdb: database rewrite tasks",
  );

  register(
    ctx,
    {
      name: "hgdb_rewrite_task_migration_report",
      description:
        "Migration report of one batch rewrite task: the per-object outcome of the deployment steps.",
      parameters: {
        taskId: { type: "string", required: true, description: "Batch rewrite task id." },
      },
      title: "查看改写任务迁移报告",
      method: "GET",
      path: (args) =>
        `/api/v1/rewrite/tasks/${identify(args.taskId, "task")}/migration-report`,
    },
    "hgdb: rewrite task migration report",
  );

  register(
    ctx,
    {
      name: "hgdb_structure_migrations",
      description:
        "Structure migration tasks created from rewrite reports, with status and target binding. Read-only: creating and executing one is not available to the agent.",
      parameters: {
        page: { type: "integer", description: "Zero-based page index; defaults to 0." },
        pageSize: {
          type: "string",
          enum: ["10", "20", "50"],
          description: "Rows per page; defaults to 10.",
        },
        keyword: { type: "string", description: "Optional keyword filter." },
      },
      title: "查看结构迁移任务",
      method: "GET",
      path: (args) =>
        `/api/v1/rewrite/migrations${query({
          page: args.page ?? 0,
          pageSize: pageSize(args.pageSize) ?? "10",
          keyword: args.keyword,
        })}`,
      check: (args) => {
        pageSize(args.pageSize);
      },
    },
    "hgdb: structure migrations",
  );

  register(
    ctx,
    {
      name: "hgdb_structure_migration_report",
      description:
        "Frozen steps of one structure migration plus what the target database actually executed.",
      parameters: {
        migrationId: {
          type: "string",
          required: true,
          description: "Structure migration id.",
        },
        page: { type: "integer", description: "Zero-based page index; defaults to 0." },
        pageSize: {
          type: "string",
          enum: ["10", "20", "50"],
          description: "Rows per page; defaults to 10.",
        },
        keyword: { type: "string", description: "Optional step filter." },
      },
      title: "查看结构迁移报告",
      method: "GET",
      path: (args) =>
        `/api/v1/rewrite/migrations/${identify(
          args.migrationId,
          "migration",
        )}/report${query({
          page: args.page ?? 0,
          pageSize: pageSize(args.pageSize) ?? "10",
          keyword: args.keyword,
        })}`,
      check: (args) => {
        pageSize(args.pageSize);
      },
    },
    "hgdb: structure migration report",
  );

  register(
    ctx,
    {
      name: "hgdb_object_list",
      description:
        "One page of objects (tables, views, routines and so on) on a datasource with per-type counts, so real objects can be selected instead of asking the user to paste SQL.",
      parameters: {
        datasourceId: {
          type: "string",
          required: true,
          description: "Configured datasource id.",
        },
        schema: { type: "string", description: "Optional schema filter." },
        type: { type: "string", description: "Optional object type filter." },
        keyword: { type: "string", description: "Optional name filter." },
        page: { type: "integer", description: "Zero-based page index; defaults to 0." },
        pageSize: {
          type: "string",
          enum: ["10", "20", "50"],
          description: "Rows per page; defaults to 10 here.",
        },
      },
      title: "查看数据源对象清单",
      method: "GET",
      path: (args) =>
        `/api/v1/datasources/${identify(
          args.datasourceId,
          "datasource",
        )}/objects${query({
          schema: args.schema,
          type: args.type,
          keyword: args.keyword,
          page: args.page ?? 0,
          pageSize: pageSize(args.pageSize) ?? "10",
        })}`,
      check: (args) => {
        pageSize(args.pageSize);
      },
    },
    "hgdb: object inventory",
  );

  register(
    ctx,
    {
      name: "hgdb_object_ddl",
      description:
        "Real DDL, columns and estimated size of one object, read from the source database. ddlStatus reports NOT_COLLECTED or UNSUPPORTED honestly instead of returning an empty script.",
      parameters: {
        datasourceId: {
          type: "string",
          required: true,
          description: "Configured datasource id.",
        },
        schema: { type: "string", required: true, description: "Object schema." },
        name: { type: "string", required: true, description: "Object name." },
        type: {
          type: "string",
          description: "Object type, e.g. TABLE, VIEW, PROCEDURE.",
        },
      },
      title: "读取对象真实 DDL",
      method: "GET",
      path: (args) =>
        `/api/v1/datasources/${identify(args.datasourceId, "datasource")}/object${query(
          { schema: args.schema, name: args.name, type: args.type },
        )}`,
      check: (args) => {
        for (const field of ["schema", "name"])
          if (
            typeof args[field] !== "string" ||
            !(args[field] as string).trim()
          )
            throw new Error(`Invalid object ${field}`);
      },
    },
    "hgdb: object DDL",
  );
}

/**
 * Registered tool names per capability switch.
 *
 * <p>Kept beside `apply` so the preset wiring and the business capability list
 * on the Agent tab can be checked against one source instead of drifting.
 */
export function registeredNames(
  config: {
    monitor?: boolean;
    inspection?: boolean;
    sync?: boolean;
    rewrite?: boolean;
  } = {},
): string[] {
  const names = ["hgdb_database_version", "hgdb_datasources"];
  if (config.monitor) names.push(...MONITOR_NAMES);
  if (config.inspection) names.push(...INSPECTION_NAMES);
  if (config.sync) names.push(...SYNC_NAMES);
  if (config.rewrite) names.push(...REWRITE_NAMES);
  return names;
}

const MONITOR_NAMES = [
  "hgdb_monitor_summary",
  "hgdb_monitor_history",
  "hgdb_monitor_aas",
  "hgdb_monitor_rollups",
  "hgdb_monitor_host",
  "hgdb_monitor_alert_levels",
  "hgdb_alerts",
  "hgdb_alert_timeline",
  "hgdb_backups",
];

const INSPECTION_NAMES = ["hgdb_inspection_reports", "hgdb_governed_instances"];

const SYNC_NAMES = [
  "hgdb_sync_capabilities",
  "hgdb_sync_summary",
  "hgdb_sync_tasks",
  "hgdb_sync_task",
  "hgdb_sync_executions",
  "hgdb_sync_execution",
  "hgdb_sync_execution_report",
  "hgdb_sync_progress",
  "hgdb_sync_scope_expand",
  "hgdb_sync_target_analysis",
  "hgdb_sync_object_resolve",
  "hgdb_sync_target_ddl_preview",
  "hgdb_sync_catalog_namespaces",
  "hgdb_sync_catalog_tables",
  "hgdb_sync_mapping_defaults",
];

const REWRITE_NAMES = [
  "hgdb_rewrite_analyze",
  "hgdb_rewrite_directions",
  "hgdb_rewrite_batch",
  "hgdb_rewrite_revision",
  "hgdb_rewrite_validate",
  "hgdb_rewrite_revise",
  "hgdb_rewrite_rules",
  "hgdb_rewrite_history",
  "hgdb_rewrite_task_objects",
  "hgdb_rewrite_database_tasks",
  "hgdb_rewrite_task_migration_report",
  "hgdb_structure_migrations",
  "hgdb_structure_migration_report",
  "hgdb_object_list",
  "hgdb_object_ddl",
];