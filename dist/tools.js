// src/host/tools.ts
import { defineTool } from "@deepseek-ai/dsh-tools";
import z from "@deepseek-ai/schemastery";
var inject = ["tools", "hgdbGateway"];
var Config = z.object({
  monitor: z.boolean().default(false),
  inspection: z.boolean().default(false),
  sync: z.boolean().default(false),
  rewrite: z.boolean().default(false)
});
var IDENTIFIER = /^[a-zA-Z0-9-]{1,64}$/;
var PAGE_SIZES = /* @__PURE__ */ new Set(["10", "20", "50"]);
var RENDER_LIMIT = 2e4;
function identify(value, label) {
  const text = typeof value === "string" ? value : "";
  if (!IDENTIFIER.test(text)) throw new Error(`Invalid ${label} identifier`);
  return text;
}
function pageSize(value) {
  if (value === void 0 || value === null || value === "") return void 0;
  const text = String(value);
  if (!PAGE_SIZES.has(text))
    throw new Error("pageSize only supports 10, 20 or 50");
  return text;
}
function query(pairs) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(pairs))
    if (value !== void 0 && value !== null && value !== "")
      search.set(key, String(value));
  const text = search.toString();
  return text ? `?${text}` : "";
}
function boundedJson(value) {
  let text;
  try {
    text = JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > RENDER_LIMIT ? `${text.slice(0, RENDER_LIMIT)}
\u2026\uFF08\u5DF2\u622A\u65AD\uFF0C\u539F\u59CB\u957F\u5EA6 ${text.length}\uFF09` : text;
}
function parseEnvelope(text) {
  try {
    const parsed = JSON.parse(text);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const envelope = parsed;
      if ("code" in envelope)
        return {
          code: String(envelope.code),
          message: typeof envelope.message === "string" ? envelope.message : void 0,
          data: envelope.data ?? null
        };
    }
    return { data: parsed };
  } catch {
    return { data: text };
  }
}
function apply(ctx, config = {}) {
  ctx.effect(
    () => ctx.tools.register(
      defineTool({
        name: "hgdb_database_version",
        description: "Read the real database product version for an already configured datasource. Performs a live connection test; it records the test timestamp and outcome on that datasource but executes no user SQL.",
        parameters: {
          datasourceId: {
            type: "string",
            required: true,
            description: "An existing authorized datasource identifier."
          }
        },
        output: {
          schema: { type: "string" },
          render: (_args, value) => [{ type: "text", text: value }]
        },
        async execute(args) {
          if (!/^[a-zA-Z0-9-]{1,64}$/.test(args.datasourceId))
            throw new Error("Invalid datasource identifier");
          const response = await ctx.hgdbGateway.request(
            "POST",
            `/api/v1/datasources/${args.datasourceId}/test`,
            "{}"
          );
          const text = await response.text();
          if (!response.ok) throw new Error(text);
          return text;
        },
        presentCall: (args) => ({
          card: "generic",
          title: "\u67E5\u8BE2\u6570\u636E\u5E93\u7248\u672C",
          kind: "other",
          rawInput: args.datasourceId
        })
      })
    ),
    "hgdb: read-only database capability"
  );
  register(
    ctx,
    {
      name: "hgdb_datasources",
      description: "List the configured datasources with their type, environment, read-only flag and revision. Credentials are never returned. Every other capability takes one of these ids.",
      parameters: {},
      title: "\u67E5\u770B\u5DF2\u914D\u7F6E\u6570\u636E\u5E93",
      method: "GET",
      path: () => "/api/v1/datasources"
    },
    "hgdb: datasource inventory"
  );
  if (config.monitor) {
    register(
      ctx,
      {
        name: "hgdb_monitor_summary",
        description: "Latest real monitoring sample per governed instance. Empty when no sample exists yet. Metrics are only collected for PostgreSQL/HGDB; other types report quality UNSUPPORTED, so do not infer numbers for them.",
        parameters: {},
        title: "\u8BFB\u53D6\u5404\u5B9E\u4F8B\u6700\u65B0\u76D1\u63A7\u6837\u672C",
        method: "GET",
        path: () => "/api/v1/monitor/summary"
      },
      "hgdb: monitor summary"
    );
    register(
      ctx,
      {
        name: "hgdb_monitor_history",
        description: "Stored monitoring samples for one instance over a window. Reads persisted samples only and never triggers a new collection.",
        parameters: {
          datasourceId: {
            type: "string",
            required: true,
            description: "Configured datasource id."
          },
          range: {
            type: "string",
            enum: ["15m", "1h", "6h", "24h", "7d"],
            description: "Window preset; defaults to 1h."
          }
        },
        title: "\u8BFB\u53D6\u8D1F\u8F7D\u4E0E\u8FDE\u63A5\u8D8B\u52BF",
        method: "GET",
        path: (args) => `/api/v1/monitor/${identify(args.datasourceId, "datasource")}/history${query(
          { range: args.range ?? "1h" }
        )}`
      },
      "hgdb: monitor history"
    );
    register(
      ctx,
      {
        name: "hgdb_monitor_aas",
        description: "Average active sessions by wait category for one instance, bucketed for the requested window. Stored samples only.",
        parameters: {
          datasourceId: {
            type: "string",
            required: true,
            description: "Configured datasource id."
          },
          range: {
            type: "string",
            enum: ["15m", "1h", "6h", "24h", "7d"],
            description: "Window preset; defaults to 1h."
          }
        },
        title: "\u8BFB\u53D6\u6D3B\u52A8\u4F1A\u8BDD\u753B\u50CF",
        method: "GET",
        path: (args) => `/api/v1/monitor/${identify(args.datasourceId, "datasource")}/aas${query(
          { range: args.range ?? "1h" }
        )}`
      },
      "hgdb: activity profile"
    );
    register(
      ctx,
      {
        name: "hgdb_monitor_rollups",
        description: "Hourly rollups for ranges longer than raw sample retention. Needed for multi-day trends because raw samples are kept about three days.",
        parameters: {
          datasourceId: {
            type: "string",
            required: true,
            description: "Configured datasource id."
          },
          days: {
            type: "integer",
            description: "Span in days, clamped to 1-365; defaults to 7."
          }
        },
        title: "\u8BFB\u53D6\u957F\u5468\u671F\u8D8B\u52BF",
        method: "GET",
        path: (args) => `/api/v1/monitor/${identify(args.datasourceId, "datasource")}/rollups${query(
          { days: args.days }
        )}`
      },
      "hgdb: monitor rollups"
    );
    register(
      ctx,
      {
        name: "hgdb_monitor_host",
        description: "Host level metrics (CPU, memory, disk) for one instance. Returns UNCONFIGURED with a reason when no SSH collector is configured, and never a substitute value.",
        parameters: {
          datasourceId: {
            type: "string",
            required: true,
            description: "Configured datasource id."
          }
        },
        title: "\u8BFB\u53D6\u4E3B\u673A\u8D44\u6E90\u6307\u6807",
        method: "GET",
        path: (args) => `/api/v1/monitor/${identify(args.datasourceId, "datasource")}/host`
      },
      "hgdb: host metrics"
    );
    register(
      ctx,
      {
        name: "hgdb_monitor_alert_levels",
        description: "Current value against threshold for each alert rule, projected from the latest stored sample. Read-only: it does not fire, acknowledge or silence an alert.",
        parameters: {
          datasourceId: {
            type: "string",
            required: true,
            description: "Configured datasource id."
          }
        },
        title: "\u8BFB\u53D6\u544A\u8B66\u9608\u503C\u6C34\u4F4D",
        method: "GET",
        path: (args) => `/api/v1/monitor/${identify(args.datasourceId, "datasource")}/alert-levels`
      },
      "hgdb: alert levels"
    );
    register(
      ctx,
      {
        name: "hgdb_alerts",
        description: "Open and recently resolved alert events, newest first. Read-only: acknowledging or silencing happens in the workbench.",
        parameters: {
          datasourceId: { type: "string", description: "Optional datasource filter." },
          level: {
            type: "string",
            description: "Optional level filter, e.g. critical or warn."
          },
          status: {
            type: "string",
            description: "Optional status filter, e.g. OPEN or RESOLVED."
          },
          limit: {
            type: "integer",
            description: "Row cap, 1-500; defaults to the server value."
          }
        },
        title: "\u67E5\u770B\u544A\u8B66\u4E8B\u4EF6",
        method: "GET",
        path: (args) => `/api/v1/alerts${query({
          datasourceId: args.datasourceId,
          level: args.level,
          status: args.status,
          limit: args.limit
        })}`
      },
      "hgdb: alert events"
    );
    register(
      ctx,
      {
        name: "hgdb_alert_timeline",
        description: "Daily alert counts grouped by level over a window, for trend explanation.",
        parameters: {
          datasourceId: { type: "string", description: "Optional datasource filter." },
          days: { type: "integer", description: "Span in days, 1-90; defaults to 7." }
        },
        title: "\u67E5\u770B\u544A\u8B66\u65F6\u95F4\u7EBF",
        method: "GET",
        path: (args) => `/api/v1/alerts/timeline${query({
          datasourceId: args.datasourceId,
          days: args.days
        })}`
      },
      "hgdb: alert timeline"
    );
    register(
      ctx,
      {
        name: "hgdb_backups",
        description: "Recent logical backup execution records for one datasource. Records what the operator registered; the platform does not run backups itself.",
        parameters: {
          datasourceId: {
            type: "string",
            required: true,
            description: "Configured datasource id."
          },
          days: { type: "integer", description: "Look-back window in days; defaults to 7." }
        },
        title: "\u67E5\u770B\u5907\u4EFD\u6267\u884C\u8BB0\u5F55",
        method: "GET",
        path: (args) => `/api/v1/backups${query({
          datasourceId: identify(args.datasourceId, "datasource"),
          days: args.days
        })}`
      },
      "hgdb: backup records"
    );
  }
  if (config.inspection) {
    register(
      ctx,
      {
        name: "hgdb_inspection_reports",
        description: "One page of inspection reports for an instance. Each row carries the full evidence payload, so no separate detail call is needed. Inspection runs on the platform schedule; no manual trigger endpoint exists.",
        parameters: {
          datasourceId: { type: "string", description: "Optional datasource filter." },
          status: {
            type: "string",
            enum: ["DONE", "FAILED"],
            description: "Optional status filter."
          },
          page: { type: "integer", description: "Zero-based page index; defaults to 0." },
          pageSize: {
            type: "string",
            enum: ["10", "20", "50"],
            description: "Rows per page; defaults to 10."
          }
        },
        title: "\u67E5\u770B\u5DE1\u68C0\u62A5\u544A",
        method: "GET",
        path: (args) => `/api/v1/inspection/reports${query({
          datasourceId: args.datasourceId,
          status: args.status,
          page: args.page ?? 0,
          pageSize: pageSize(args.pageSize) ?? "10"
        })}`,
        check: (args) => {
          pageSize(args.pageSize);
        }
      },
      "hgdb: inspection reports"
    );
    register(
      ctx,
      {
        name: "hgdb_governed_instances",
        description: "Which instances the platform governs and each one's monitoring and inspection switches, plus the active collection configuration. Explains why an instance has no report.",
        parameters: {},
        title: "\u67E5\u770B\u7EB3\u7BA1\u5B9E\u4F8B\u4E0E\u5DE1\u68C0\u5F00\u5173",
        method: "GET",
        path: () => "/api/v1/settings/instances"
      },
      "hgdb: governed instances"
    );
  }
  if (config.sync) {
    register(
      ctx,
      {
        name: "hgdb_sync_capabilities",
        description: "The only trustworthy statement of what this deployment can execute: engine readiness, implemented versus blocked modes, split and table limits, plus each direction's verification status. Quote it instead of guessing.",
        parameters: {},
        title: "\u8BFB\u53D6\u8FC1\u79FB\u5F15\u64CE\u4E0E\u6A21\u5F0F\u80FD\u529B",
        method: "GET",
        path: () => "/api/v1/sync/capabilities"
      },
      "hgdb: sync capabilities"
    );
    register(
      ctx,
      {
        name: "hgdb_sync_summary",
        description: "Migration overview: host runtime facts plus task counts, results and type distribution.",
        parameters: {},
        title: "\u67E5\u770B\u8FC1\u79FB\u6982\u89C8",
        method: "GET",
        path: () => "/api/v1/sync/summary"
      },
      "hgdb: sync summary"
    );
    register(
      ctx,
      {
        name: "hgdb_sync_tasks",
        description: "One page of migration tasks with status, phase and allowed actions. Read-only: creating, executing, pausing or cancelling is not available to the agent.",
        parameters: {
          page: { type: "integer", description: "Zero-based page index; defaults to 0." },
          pageSize: {
            type: "string",
            enum: ["10", "20", "50"],
            description: "Rows per page; defaults to 10."
          },
          keyword: { type: "string", description: "Optional name or id filter." },
          status: { type: "string", description: "Optional status filter." }
        },
        title: "\u67E5\u770B\u8FC1\u79FB\u4EFB\u52A1",
        method: "GET",
        path: (args) => `/api/v1/sync/tasks${query({
          page: args.page ?? 0,
          pageSize: pageSize(args.pageSize) ?? "10",
          keyword: args.keyword,
          status: args.status
        })}`,
        check: (args) => {
          pageSize(args.pageSize);
        }
      },
      "hgdb: sync tasks"
    );
    register(
      ctx,
      {
        name: "hgdb_sync_task",
        description: "One migration task's configuration, status, and the actions it blocks with their reasons.",
        parameters: {
          taskId: { type: "string", required: true, description: "Migration task id." }
        },
        title: "\u67E5\u770B\u8FC1\u79FB\u4EFB\u52A1\u8BE6\u60C5",
        method: "GET",
        path: (args) => `/api/v1/sync/tasks/${identify(args.taskId, "task")}`
      },
      "hgdb: sync task detail"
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
            description: "Rows per page; defaults to 10."
          }
        },
        title: "\u67E5\u770B\u6267\u884C\u8BB0\u5F55",
        method: "GET",
        path: (args) => `/api/v1/sync/tasks/${identify(
          args.taskId,
          "task"
        )}/executions${query({
          page: args.page ?? 0,
          pageSize: pageSize(args.pageSize) ?? "10"
        })}`,
        check: (args) => {
          pageSize(args.pageSize);
        }
      },
      "hgdb: sync executions"
    );
    register(
      ctx,
      {
        name: "hgdb_sync_execution",
        description: "One execution snapshot: phase, attempt, result code and result message.",
        parameters: {
          taskId: { type: "string", required: true, description: "Migration task id." },
          executionId: { type: "string", required: true, description: "Execution id." }
        },
        title: "\u67E5\u770B\u5355\u6B21\u6267\u884C\u8BE6\u60C5",
        method: "GET",
        path: (args) => `/api/v1/sync/tasks/${identify(args.taskId, "task")}/executions/${identify(
          args.executionId,
          "execution"
        )}`
      },
      "hgdb: sync execution detail"
    );
    register(
      ctx,
      {
        name: "hgdb_sync_execution_report",
        description: "Per-execution report built only from the execution snapshot, table results, verification evidence and target acknowledgements.",
        parameters: {
          taskId: { type: "string", required: true, description: "Migration task id." },
          executionId: { type: "string", required: true, description: "Execution id." }
        },
        title: "\u67E5\u770B\u6267\u884C\u62A5\u544A",
        method: "GET",
        path: (args) => `/api/v1/sync/tasks/${identify(
          args.taskId,
          "task"
        )}/executions/${identify(args.executionId, "execution")}/report`
      },
      "hgdb: sync execution report"
    );
    register(
      ctx,
      {
        name: "hgdb_sync_progress",
        description: "Live progress counters and statistics for one execution. Poll this; the agent cannot subscribe to the server event stream.",
        parameters: {
          taskId: { type: "string", required: true, description: "Migration task id." },
          executionId: { type: "string", required: true, description: "Execution id." }
        },
        title: "\u67E5\u770B\u6267\u884C\u8FDB\u5EA6",
        method: "GET",
        path: (args) => `/api/v1/sync/tasks/${identify(
          args.taskId,
          "task"
        )}/executions/${identify(args.executionId, "execution")}/progress`
      },
      "hgdb: sync progress"
    );
    register(
      ctx,
      {
        name: "hgdb_sync_scope_expand",
        description: "Expand a read scope (whole database, selected schemas or selected tables) into the concrete table list. Read-only analysis; it creates no task.",
        parameters: {
          datasourceId: {
            type: "string",
            required: true,
            description: "Source datasource id."
          },
          scope: {
            type: "string",
            description: "Scope kind as accepted by the workbench, e.g. ALL, SCHEMA or TABLE."
          },
          namespaces: {
            type: "array",
            items: { type: "string" },
            description: "Schema names for a schema scope."
          },
          includeTables: {
            type: "array",
            items: { type: "string" },
            description: "Explicit table names for a table scope."
          },
          excludeTables: {
            type: "array",
            items: { type: "string" },
            description: "Tables to exclude from the expanded set."
          }
        },
        title: "\u5C55\u5F00\u8FC1\u79FB\u8303\u56F4",
        method: "POST",
        path: () => "/api/v1/sync/scope/expand",
        body: (args) => ({
          datasourceId: identify(args.datasourceId, "datasource"),
          scope: args.scope,
          namespaces: args.namespaces,
          includeTables: args.includeTables,
          excludeTables: args.excludeTables
        })
      },
      "hgdb: scope expansion"
    );
    register(
      ctx,
      {
        name: "hgdb_sync_target_analysis",
        description: "Read-only target precheck: target schema presence, same-named objects and column compatibility for the given table pairs. Never creates, drops or alters anything.",
        parameters: {
          sourceDatasourceId: {
            type: "string",
            required: true,
            description: "Source datasource id."
          },
          targetDatasourceId: {
            type: "string",
            required: true,
            description: "Target datasource id."
          },
          mode: {
            type: "string",
            description: "Migration mode under evaluation, e.g. FULL or CDC."
          },
          targetSchema: { type: "string", description: "Target schema to analyse." },
          createSchema: {
            type: "boolean",
            description: "Whether the plan intends to create the schema; the analysis itself is read-only either way."
          },
          tables: {
            type: "array",
            required: true,
            items: {
              type: "object",
              additionalProperties: true,
              properties: {
                sourceTable: { type: "string" },
                targetTable: { type: "string" }
              }
            },
            description: "Source to target table pairs."
          }
        },
        title: "\u9884\u68C0\u76EE\u6807\u7AEF\u5BF9\u8C61\u4E0E\u5217\u517C\u5BB9\u6027",
        method: "POST",
        path: () => "/api/v1/sync/target-analysis",
        body: (args) => ({
          sourceDatasourceId: identify(args.sourceDatasourceId, "datasource"),
          targetDatasourceId: identify(args.targetDatasourceId, "datasource"),
          mode: args.mode,
          targetSchema: args.targetSchema,
          tables: args.tables,
          createSchema: args.createSchema
        })
      },
      "hgdb: target analysis"
    );
    register(
      ctx,
      {
        name: "hgdb_sync_object_resolve",
        description: "Object alignment between source and target: whether a same-named object exists and how it is classified (HIT, MISS, COLUMN_MISMATCH, UNKNOWN). Read-only; it creates and drops nothing.",
        parameters: {
          sourceId: { type: "string", required: true, description: "Source datasource id." },
          targetId: { type: "string", required: true, description: "Target datasource id." },
          state: {
            type: "string",
            enum: ["HIT", "MISS", "COLUMN_MISMATCH", "UNKNOWN"],
            description: "Optional server-side state filter."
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
                where: { type: "string" }
              }
            },
            description: "Table pairs to resolve."
          }
        },
        title: "\u5206\u6790\u6E90\u76EE\u6807\u5BF9\u8C61\u5BF9\u9F50",
        method: "POST",
        path: () => "/api/v1/sync/object-resolve",
        body: (args) => ({
          sourceId: identify(args.sourceId, "datasource"),
          targetId: identify(args.targetId, "datasource"),
          tables: args.tables,
          state: args.state
        })
      },
      "hgdb: object alignment"
    );
    register(
      ctx,
      {
        name: "hgdb_sync_target_ddl_preview",
        description: "Read-only target DDL preview: the CREATE and DROP statements a migration would need, plus risk notes. Returns executed=false and never creates or overwrites a table.",
        parameters: {
          sourceId: { type: "string", required: true, description: "Source datasource id." },
          targetId: { type: "string", required: true, description: "Target datasource id." },
          mode: {
            type: "string",
            enum: ["CREATE_IF_ABSENT", "OVERWRITE"],
            description: "Previewed strategy; still a preview only."
          },
          tables: {
            type: "array",
            required: true,
            items: {
              type: "object",
              additionalProperties: true,
              properties: {
                sourceTable: { type: "string" },
                targetTable: { type: "string" }
              }
            },
            description: "Table pairs to preview."
          }
        },
        title: "\u9884\u89C8\u76EE\u6807\u7AEF\u5EFA\u8868\u8BED\u53E5",
        method: "POST",
        path: () => "/api/v1/sync/target-ddl/preview",
        body: (args) => ({
          sourceId: identify(args.sourceId, "datasource"),
          targetId: identify(args.targetId, "datasource"),
          mode: args.mode ?? "CREATE_IF_ABSENT",
          tables: args.tables
        })
      },
      "hgdb: target DDL preview"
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
            description: "Configured datasource id."
          }
        },
        title: "\u67E5\u770B\u6E90\u5E93\u547D\u540D\u7A7A\u95F4",
        method: "GET",
        path: (args) => `/api/v1/sync/catalog/${identify(args.datasourceId, "datasource")}/namespaces`
      },
      "hgdb: catalog namespaces"
    );
    register(
      ctx,
      {
        name: "hgdb_sync_catalog_tables",
        description: "One page of tables in a namespace with estimated row and size facts, so a migration scope can be reasoned about without touching data.",
        parameters: {
          datasourceId: {
            type: "string",
            required: true,
            description: "Configured datasource id."
          },
          namespace: { type: "string", description: "Namespace to list." },
          keyword: { type: "string", description: "Optional table name filter." },
          kind: { type: "string", description: "Optional object kind filter." },
          page: { type: "integer", description: "Zero-based page index; defaults to 0." },
          pageSize: {
            type: "string",
            enum: ["10", "20", "50"],
            description: "Rows per page; defaults to 10."
          }
        },
        title: "\u67E5\u770B\u6E90\u5E93\u8868\u6E05\u5355",
        method: "GET",
        path: (args) => `/api/v1/sync/catalog/${identify(
          args.datasourceId,
          "datasource"
        )}/tables${query({
          namespace: args.namespace,
          keyword: args.keyword,
          kind: args.kind,
          page: args.page ?? 0,
          pageSize: pageSize(args.pageSize) ?? "10"
        })}`,
        check: (args) => {
          pageSize(args.pageSize);
        }
      },
      "hgdb: catalog tables"
    );
    register(
      ctx,
      {
        name: "hgdb_sync_mapping_defaults",
        description: "Default field-role mapping rules, so a proposed mapping is compared against the platform's own defaults instead of being invented.",
        parameters: {},
        title: "\u67E5\u770B\u5B57\u6BB5\u6620\u5C04\u9ED8\u8BA4\u89C4\u5219",
        method: "GET",
        path: () => "/api/v1/sync/mapping-defaults"
      },
      "hgdb: mapping defaults"
    );
  }
  if (config.rewrite) registerRewrite(ctx);
}
function register(ctx, spec, label) {
  ctx.effect(
    () => ctx.tools.register(
      defineTool({
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters,
        output: {
          // Unconstrained JSON: pages differ per route, and the renderer keeps
          // the shape visible instead of flattening it into a string.
          schema: { type: "json" },
          render: (_args, value) => [
            { type: "text", text: boundedJson(value) }
          ]
        },
        async execute(args) {
          const values = args;
          spec.check?.(values);
          const body = spec.body?.(values);
          const response = await ctx.hgdbGateway.request(
            spec.method,
            spec.path(values),
            body === void 0 ? void 0 : JSON.stringify(body)
          );
          const text = await response.text();
          const parsed = parseEnvelope(text);
          if (!response.ok)
            throw new Error(parsed.message ?? text);
          if (parsed.code !== void 0 && parsed.code !== "OK")
            throw new Error(parsed.message ?? parsed.code);
          return parsed.data;
        },
        presentCall: () => ({
          card: "generic",
          title: spec.title,
          kind: "other"
        })
      })
    ),
    label
  );
}
function registerRewrite(ctx) {
  const output = {
    schema: { type: "string" },
    render: (_args, value) => [
      { type: "text", text: value }
    ]
  };
  async function invoke(method, path, body, key) {
    const response = await ctx.hgdbGateway.request(
      method,
      path,
      body === void 0 ? void 0 : JSON.stringify(body),
      key
    );
    const value = await response.text();
    if (!response.ok) throw new Error(value);
    return value;
  }
  ctx.effect(
    () => ctx.tools.register(
      defineTool({
        name: "hgdb_rewrite_analyze",
        description: "Analyze one provided SQL/DDL script between MYSQL, ORACLE, SQLSERVER, POSTGRESQL. Saves an immutable candidate and evidence. Never connects, approves, deploys or executes SQL. Unsupported attributes are blocked; semanticValidation remains NOT_RUN.",
        parameters: {
          requestKey: {
            type: "string",
            description: "Stable request UUID; reuse exactly when retrying this analysis."
          },
          targetSchema: {
            type: "string",
            description: "Optional explicit target namespace. Do not guess a database/schema mapping."
          },
          sourceDialect: {
            type: "string",
            required: true,
            description: "MYSQL, ORACLE, SQLSERVER or POSTGRESQL."
          },
          targetDialect: {
            type: "string",
            required: true,
            description: "MYSQL, ORACLE, SQLSERVER or POSTGRESQL."
          },
          sourceVersion: {
            type: "string",
            required: true,
            description: "Explicit numeric source version."
          },
          targetVersion: {
            type: "string",
            required: true,
            description: "Explicit numeric target version."
          },
          sql: {
            type: "string",
            required: true,
            description: "User-provided SQL/DDL, 1-200000 characters. No credentials."
          }
        },
        output,
        async execute(args) {
          const allowed = ["MYSQL", "ORACLE", "SQLSERVER", "POSTGRESQL"];
          if (!allowed.includes(args.sourceDialect) || !allowed.includes(args.targetDialect) || !args.sql.trim() || args.sql.length > 2e5)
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
              objectType: "AUTO"
            }),
            args.requestKey ?? crypto.randomUUID()
          );
          const value = await response.text();
          if (!response.ok) throw new Error(value);
          return value;
        },
        presentCall: () => ({
          card: "generic",
          title: "\u5206\u6790\u56DB\u5E93 SQL \u6539\u5199\u5019\u9009",
          kind: "other"
        })
      })
    ),
    "hgdb: bounded rewrite analysis"
  );
  ctx.effect(
    () => ctx.tools.register(
      defineTool({
        name: "hgdb_rewrite_directions",
        description: "Discover registered concrete SQL rewrite subclasses and their bounded features for source and target dialects. A registered direction is not proof of database semantic equivalence.",
        parameters: {},
        output,
        execute: () => invoke("GET", "/api/v1/rewrite/directions"),
        presentCall: () => ({
          card: "generic",
          title: "\u67E5\u8BE2\u6570\u636E\u5E93\u8F6C\u6362\u8303\u56F4",
          kind: "other"
        })
      })
    ),
    "hgdb: rewrite direction discovery"
  );
  ctx.effect(
    () => ctx.tools.register(
      defineTool({
        name: "hgdb_rewrite_batch",
        description: "Analyze 1-20 user-provided SQL/DDL items via the source/target concrete Java rewriter. Related tables must be in one item. Saves per-item evidence and failures. Never collects, connects, approves, deploys or executes database SQL.",
        parameters: {
          sourceDialect: {
            type: "string",
            enum: ["MYSQL", "ORACLE", "SQLSERVER", "POSTGRESQL"],
            required: true
          },
          targetDialect: {
            type: "string",
            enum: ["MYSQL", "ORACLE", "SQLSERVER", "POSTGRESQL"],
            required: true
          },
          sourceVersion: { type: "string", required: true },
          targetVersion: { type: "string", required: true },
          targetSchema: { type: "string" },
          requestKey: {
            type: "string",
            description: "Stable request UUID, reuse on retry."
          },
          items: {
            type: "array",
            required: true,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                key: { type: "string", required: true },
                sql: { type: "string", required: true }
              }
            }
          }
        },
        output,
        execute(args) {
          if (args.items.length < 1 || args.items.length > 20 || args.items.reduce((n, i) => n + i.sql.length, 0) > 5e5)
            throw new Error("Batch size exceeds bounds");
          const { requestKey, ...body } = args;
          return invoke(
            "POST",
            "/api/v1/rewrite/tasks",
            body,
            requestKey ?? crypto.randomUUID()
          );
        },
        presentCall: () => ({
          card: "generic",
          title: "\u6279\u91CF\u5206\u6790 SQL \u6539\u5199",
          kind: "other"
        })
      })
    ),
    "hgdb: bounded rewrite batch"
  );
  ctx.effect(
    () => ctx.tools.register(
      defineTool({
        name: "hgdb_rewrite_revision",
        description: "Read an existing immutable SQL rewrite revision, original source, actual chosen engine and its rule set. Does not execute SQL.",
        parameters: { revisionId: { type: "string", required: true } },
        output,
        execute(args) {
          if (!/^[a-zA-Z0-9-]{1,64}$/.test(args.revisionId))
            throw new Error("Invalid revision identifier");
          return invoke("GET", `/api/v1/rewrite/revisions/${args.revisionId}`);
        },
        presentCall: () => ({
          card: "generic",
          title: "\u67E5\u770B SQL \u6539\u5199\u8BC1\u636E",
          kind: "other"
        })
      })
    ),
    "hgdb: immutable revision evidence"
  );
  ctx.effect(
    () => ctx.tools.register(
      defineTool({
        name: "hgdb_rewrite_validate",
        description: "Reparse a stored revision using its target dialect; returns targetParse plus semanticValidation NOT_RUN. Does not connect to a database, approve or execute SQL.",
        parameters: { revisionId: { type: "string", required: true } },
        output,
        execute(args) {
          if (!/^[a-zA-Z0-9-]{1,64}$/.test(args.revisionId))
            throw new Error("Invalid revision identifier");
          return invoke(
            "POST",
            `/api/v1/rewrite/revisions/${args.revisionId}/validate`,
            {}
          );
        },
        presentCall: () => ({
          card: "generic",
          title: "\u590D\u6838\u76EE\u6807 SQL \u8BED\u6CD5",
          kind: "other"
        })
      })
    ),
    "hgdb: target syntax validation"
  );
  ctx.effect(
    () => ctx.tools.register(
      defineTool({
        name: "hgdb_rewrite_revise",
        description: "Save a manually corrected candidate SQL as a NEW immutable revision of an existing one, after the target dialect accepts it. Use this after analysis or validation reported target syntax problems, or when a rule hit says the conversion needs human review. The server re-parses the supplied SQL against the target dialect and rejects it with the diagnostics when it still does not parse; DROP/ALTER/session-control statements are refused. Requires the parent revision's exact sha256 (from the analysis or revision read) as a concurrency guard. The new revision carries no rule hits and no structural proof, and semanticValidation stays NOT_RUN, so a correction never inherits the parent's evidence. Does not connect to a database, approve or execute SQL.",
        parameters: {
          revisionId: {
            type: "string",
            required: true,
            description: "Parent revision whose candidate is being corrected. Its target dialect decides how the new SQL is parsed."
          },
          expectedParentHash: {
            type: "string",
            required: true,
            description: "The parent revision's sha256 exactly as read. A mismatch is rejected as STALE_REVISION instead of overwriting a newer candidate."
          },
          sql: {
            type: "string",
            required: true,
            description: "The corrected SQL/DDL, 1-200000 characters. Only CREATE/SELECT/INSERT/UPDATE/DELETE statements are accepted."
          },
          requestKey: {
            type: "string",
            description: "Stable request UUID; reuse exactly when retrying this correction."
          }
        },
        output,
        async execute(args) {
          if (!/^[a-zA-Z0-9-]{1,64}$/.test(args.revisionId))
            throw new Error("Invalid revision identifier");
          if (!args.expectedParentHash.trim())
            throw new Error("expectedParentHash is required");
          if (!args.sql.trim() || args.sql.length > 2e5)
            throw new Error("Invalid SQL length");
          return invoke(
            "POST",
            `/api/v1/rewrite/revisions/${args.revisionId}/edit`,
            { sql: args.sql, expectedParentHash: args.expectedParentHash },
            args.requestKey ?? crypto.randomUUID()
          );
        },
        presentCall: () => ({
          card: "generic",
          title: "\u4FDD\u5B58\u4EBA\u5DE5\u4FEE\u6B63\u540E\u7684\u5019\u9009 SQL",
          kind: "other"
        })
      })
    ),
    "hgdb: manual candidate correction"
  );
  register(
    ctx,
    {
      name: "hgdb_rewrite_rules",
      description: "Search the rewrite rule catalogue: rule id, version, title, risk, and the validation each rule requires.",
      parameters: {
        query: { type: "string", description: "Optional id or title filter." }
      },
      title: "\u67E5\u8BE2\u6539\u5199\u89C4\u5219\u5E93",
      method: "GET",
      path: (args) => `/api/v1/rewrite/rules${query({ query: args.query })}`
    },
    "hgdb: rewrite rules"
  );
  register(
    ctx,
    {
      name: "hgdb_rewrite_history",
      description: "One page of stored rewrite revisions, newest first, so a follow-up answer can cite real revision ids instead of a guess.",
      parameters: {
        page: { type: "integer", description: "Zero-based page index; defaults to 0." },
        pageSize: {
          type: "string",
          enum: ["10", "20", "50"],
          description: "Rows per page; defaults to 10."
        }
      },
      title: "\u67E5\u770B\u6539\u5199\u5386\u53F2",
      method: "GET",
      path: (args) => `/api/v1/rewrite/revisions${query({
        page: args.page ?? 0,
        pageSize: pageSize(args.pageSize) ?? "10"
      })}`,
      check: (args) => {
        pageSize(args.pageSize);
      }
    },
    "hgdb: rewrite history"
  );
  register(
    ctx,
    {
      name: "hgdb_rewrite_task_objects",
      description: "Per-object rows of one batch rewrite report: state, diagnostics, and the candidate attached to each object.",
      parameters: {
        taskId: { type: "string", required: true, description: "Batch rewrite task id." },
        page: { type: "integer", description: "Zero-based page index; defaults to 0." },
        pageSize: {
          type: "string",
          enum: ["10", "20", "50"],
          description: "Rows per page; defaults to 10."
        },
        keyword: { type: "string", description: "Optional object name filter." },
        state: { type: "string", description: "Optional per-object state filter." }
      },
      title: "\u67E5\u770B\u6279\u91CF\u6539\u5199\u5BF9\u8C61\u7ED3\u679C",
      method: "GET",
      path: (args) => `/api/v1/rewrite/tasks/${identify(args.taskId, "task")}/objects${query({
        page: args.page ?? 0,
        pageSize: pageSize(args.pageSize) ?? "10",
        keyword: args.keyword,
        state: args.state
      })}`,
      check: (args) => {
        pageSize(args.pageSize);
      }
    },
    "hgdb: rewrite task objects"
  );
  register(
    ctx,
    {
      name: "hgdb_rewrite_database_tasks",
      description: "Database-sourced batch rewrite tasks with their status and result counts.",
      parameters: {
        page: { type: "integer", description: "Zero-based page index; defaults to 0." },
        pageSize: {
          type: "string",
          enum: ["10", "20", "50"],
          description: "Rows per page; defaults to 10."
        },
        status: { type: "string", description: "Optional status filter." },
        keyword: { type: "string", description: "Optional keyword filter." }
      },
      title: "\u67E5\u770B\u6570\u636E\u5E93\u6279\u91CF\u6539\u5199\u4EFB\u52A1",
      method: "GET",
      path: (args) => `/api/v1/rewrite/tasks/database${query({
        page: args.page ?? 0,
        pageSize: pageSize(args.pageSize) ?? "10",
        status: args.status,
        keyword: args.keyword
      })}`,
      check: (args) => {
        pageSize(args.pageSize);
      }
    },
    "hgdb: database rewrite tasks"
  );
  register(
    ctx,
    {
      name: "hgdb_rewrite_task_migration_report",
      description: "Migration report of one batch rewrite task: the per-object outcome of the deployment steps.",
      parameters: {
        taskId: { type: "string", required: true, description: "Batch rewrite task id." }
      },
      title: "\u67E5\u770B\u6539\u5199\u4EFB\u52A1\u8FC1\u79FB\u62A5\u544A",
      method: "GET",
      path: (args) => `/api/v1/rewrite/tasks/${identify(args.taskId, "task")}/migration-report`
    },
    "hgdb: rewrite task migration report"
  );
  register(
    ctx,
    {
      name: "hgdb_structure_migrations",
      description: "Structure migration tasks created from rewrite reports, with status and target binding. Read-only: creating and executing one is not available to the agent.",
      parameters: {
        page: { type: "integer", description: "Zero-based page index; defaults to 0." },
        pageSize: {
          type: "string",
          enum: ["10", "20", "50"],
          description: "Rows per page; defaults to 10."
        },
        keyword: { type: "string", description: "Optional keyword filter." }
      },
      title: "\u67E5\u770B\u7ED3\u6784\u8FC1\u79FB\u4EFB\u52A1",
      method: "GET",
      path: (args) => `/api/v1/rewrite/migrations${query({
        page: args.page ?? 0,
        pageSize: pageSize(args.pageSize) ?? "10",
        keyword: args.keyword
      })}`,
      check: (args) => {
        pageSize(args.pageSize);
      }
    },
    "hgdb: structure migrations"
  );
  register(
    ctx,
    {
      name: "hgdb_structure_migration_report",
      description: "Frozen steps of one structure migration plus what the target database actually executed.",
      parameters: {
        migrationId: {
          type: "string",
          required: true,
          description: "Structure migration id."
        },
        page: { type: "integer", description: "Zero-based page index; defaults to 0." },
        pageSize: {
          type: "string",
          enum: ["10", "20", "50"],
          description: "Rows per page; defaults to 10."
        },
        keyword: { type: "string", description: "Optional step filter." }
      },
      title: "\u67E5\u770B\u7ED3\u6784\u8FC1\u79FB\u62A5\u544A",
      method: "GET",
      path: (args) => `/api/v1/rewrite/migrations/${identify(
        args.migrationId,
        "migration"
      )}/report${query({
        page: args.page ?? 0,
        pageSize: pageSize(args.pageSize) ?? "10",
        keyword: args.keyword
      })}`,
      check: (args) => {
        pageSize(args.pageSize);
      }
    },
    "hgdb: structure migration report"
  );
  register(
    ctx,
    {
      name: "hgdb_object_list",
      description: "One page of objects (tables, views, routines and so on) on a datasource with per-type counts, so real objects can be selected instead of asking the user to paste SQL.",
      parameters: {
        datasourceId: {
          type: "string",
          required: true,
          description: "Configured datasource id."
        },
        schema: { type: "string", description: "Optional schema filter." },
        type: { type: "string", description: "Optional object type filter." },
        keyword: { type: "string", description: "Optional name filter." },
        page: { type: "integer", description: "Zero-based page index; defaults to 0." },
        pageSize: {
          type: "string",
          enum: ["10", "20", "50"],
          description: "Rows per page; defaults to 10 here."
        }
      },
      title: "\u67E5\u770B\u6570\u636E\u6E90\u5BF9\u8C61\u6E05\u5355",
      method: "GET",
      path: (args) => `/api/v1/datasources/${identify(
        args.datasourceId,
        "datasource"
      )}/objects${query({
        schema: args.schema,
        type: args.type,
        keyword: args.keyword,
        page: args.page ?? 0,
        pageSize: pageSize(args.pageSize) ?? "10"
      })}`,
      check: (args) => {
        pageSize(args.pageSize);
      }
    },
    "hgdb: object inventory"
  );
  register(
    ctx,
    {
      name: "hgdb_object_ddl",
      description: "Real DDL, columns and estimated size of one object, read from the source database. ddlStatus reports NOT_COLLECTED or UNSUPPORTED honestly instead of returning an empty script.",
      parameters: {
        datasourceId: {
          type: "string",
          required: true,
          description: "Configured datasource id."
        },
        schema: { type: "string", required: true, description: "Object schema." },
        name: { type: "string", required: true, description: "Object name." },
        type: {
          type: "string",
          description: "Object type, e.g. TABLE, VIEW, PROCEDURE."
        }
      },
      title: "\u8BFB\u53D6\u5BF9\u8C61\u771F\u5B9E DDL",
      method: "GET",
      path: (args) => `/api/v1/datasources/${identify(args.datasourceId, "datasource")}/object${query(
        { schema: args.schema, name: args.name, type: args.type }
      )}`,
      check: (args) => {
        for (const field of ["schema", "name"])
          if (typeof args[field] !== "string" || !args[field].trim())
            throw new Error(`Invalid object ${field}`);
      }
    },
    "hgdb: object DDL"
  );
}
function registeredNames(config = {}) {
  const names = ["hgdb_database_version", "hgdb_datasources"];
  if (config.monitor) names.push(...MONITOR_NAMES);
  if (config.inspection) names.push(...INSPECTION_NAMES);
  if (config.sync) names.push(...SYNC_NAMES);
  if (config.rewrite) names.push(...REWRITE_NAMES);
  return names;
}
var MONITOR_NAMES = [
  "hgdb_monitor_summary",
  "hgdb_monitor_history",
  "hgdb_monitor_aas",
  "hgdb_monitor_rollups",
  "hgdb_monitor_host",
  "hgdb_monitor_alert_levels",
  "hgdb_alerts",
  "hgdb_alert_timeline",
  "hgdb_backups"
];
var INSPECTION_NAMES = ["hgdb_inspection_reports", "hgdb_governed_instances"];
var SYNC_NAMES = [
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
  "hgdb_sync_mapping_defaults"
];
var REWRITE_NAMES = [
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
  "hgdb_object_ddl"
];
export {
  Config,
  apply,
  inject,
  registeredNames
};
//# sourceMappingURL=tools.js.map
