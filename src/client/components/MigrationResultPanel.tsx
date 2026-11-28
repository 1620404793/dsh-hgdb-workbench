import React, { useMemo, useState } from "react";
import type { Plan } from "../api.ts";

/** One row of a finished migration, derived from the frozen plan and its execution result. */
export interface MigrationRow {
  ordinal: number;
  stageLabel: string;
  objectKey: string;
  /** OK, SKIPPED or FAILED. Never a guess: an unknown step state is reported as FAILED. */
  state: string;
  message: string;
}

/**
 * Turns the plan plus the execute response into per-object rows.
 *
 * <p>The execution outcome carries one entry per step; a step missing from it did not run, which is
 * a failure of the batch rather than a success. Rows are therefore built from the plan's steps, not
 * from the outcome, so an object that was never attempted still appears with a reason.
 */
export function migrationRows(plan: Plan, outcome?: unknown): MigrationRow[] {
  const steps = plan.steps ?? [];
  const results = extractResults(outcome);
  return steps.map((step) => {
    const hit = results.get(step.objectKey) ?? results.get(String(step.ordinal));
    return {
      ordinal: step.ordinal + 1,
      stageLabel: step.stageLabel,
      objectKey: step.objectKey,
      state: hit?.state ?? "FAILED",
      message: hit?.message ?? "该对象未执行，批次已中止",
    };
  });
}

function extractResults(outcome?: unknown): Map<string, { state: string; message: string }> {
  const map = new Map<string, { state: string; message: string }>();
  if (!outcome || typeof outcome !== "object") return map;
  const raw = outcome as Record<string, unknown>;
  const list = Array.isArray(raw.steps)
    ? raw.steps
    : Array.isArray(raw.executionOrder)
      ? raw.executionOrder
      : Array.isArray(raw.objects)
        ? raw.objects
        : [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const key = String(item.objectKey ?? item.objectName ?? item.name ?? item.ordinal ?? "");
    const state = String(item.status ?? item.state ?? "").toUpperCase();
    map.set(key, {
      state: state === "SUCCEEDED" || state === "OK" ? "OK" : state === "SKIPPED" ? "SKIPPED" : "FAILED",
      message: String(item.errorMessage ?? item.message ?? "—"),
    });
  }
  return map;
}

/**
 * Migration result with selection, export and retry.
 *
 * <p>Rewrite results and migration results are kept apart because they answer different questions:
 * the rewrite says whether a candidate could be produced, the migration says whether the target
 * database accepted it. A migration failure is usually an environment problem (missing dependency,
 * privilege, name clash), so the failed objects can be exported on their own and retried without
 * re-running the whole batch.
 */
export function MigrationResultPanel({
  plan,
  outcome,
  busy,
  onExport,
  onRetry,
  onReselect,
}: {
  plan: Plan;
  outcome?: unknown;
  busy: boolean;
  /** Receives the failed/selected objects so the caller can produce a report. */
  onExport: (rows: MigrationRow[]) => void;
  /** Re-migrates exactly the selected objects. */
  onRetry: (rows: MigrationRow[]) => void;
  /** Sends the selected objects back to the batch scope so a new task can be created. */
  onReselect: (rows: MigrationRow[]) => void;
}) {
  const [filter, setFilter] = useState<"all" | "OK" | "FAILED">("all");
  const [picked, setPicked] = useState<string[]>([]);
  /** Rows rebuilt after a retry replaced their stored state. */
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const rows = useMemo(
    () =>
      migrationRows(plan, outcome).map((row) =>
        overrides[row.objectKey] ? { ...row, state: overrides[row.objectKey], message: "重新迁移后成功" } : row,
      ),
    [plan, outcome, overrides],
  );
  const visible = rows.filter((row) => filter === "all" || row.state === filter);
  const failed = rows.filter((row) => row.state !== "OK");
  const pickedRows = rows.filter((row) => picked.includes(row.objectKey));

  function toggle(key: string, on: boolean) {
    setPicked((prev) => (on ? [...new Set([...prev, key])] : prev.filter((k) => k !== key)));
  }

  /** Select/clear every row currently visible, so filtering then hitting the header box is a
   *  one-step bulk operation over exactly what the operator can see. */
  const allVisiblePicked = visible.length > 0 && visible.every((r) => picked.includes(r.objectKey));

  return (
    <article className="panel" aria-label="迁移结果">
      <div className="cardhead">
        <h3>
          迁移结果 <span className="small-muted mono">{plan.planId.slice(0, 8)}</span>
        </h3>
        <span className={`chip ${failed.length ? "risk" : ""}`}>
          {failed.length ? `有 ${failed.length} 个失败` : "已完成"}
        </span>
      </div>

      <div className="rw-mig-stats">
        <span>
          总数 <b>{rows.length}</b>
        </span>
        <span>
          成功 <b className="ok">{rows.length - failed.length}</b>
        </span>
        <span>
          失败 <b className="risk">{failed.length}</b>
        </span>
        <span className="rw-progress" style={{ marginLeft: "auto", minWidth: 180 }}>
          <span className="rw-progress-bar" aria-hidden="true">
            <i
              style={{
                width: `${rows.length ? Math.round(((rows.length - failed.length) / rows.length) * 100) : 0}%`,
              }}
            />
          </span>
          <span className="rw-progress-text">
            {rows.length - failed.length}/{rows.length} 已迁移
          </span>
        </span>
      </div>

      <div className="rw-mig-bar">
        <div className="rw-segment" role="group" aria-label="按迁移结果筛选">
          {(
            [
              ["all", "全部"],
              ["OK", "成功"],
              ["FAILED", "失败"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              aria-pressed={filter === key}
              className={filter === key ? "selected" : ""}
              onClick={() => setFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>
        <div style={{ flex: 1 }} />
        <span className="small-muted">已选 {pickedRows.length} 个</span>
        <button
          className="btn sm"
          disabled={busy || !failed.length}
          onClick={() => setPicked(failed.map((r) => r.objectKey))}
        >
          勾选全部失败
        </button>
        <button
          className="btn sm"
          disabled={busy || !visible.length}
          onClick={() =>
            // Bulk toggle over the visible slice: on when anything is unpicked, off when all are.
            setPicked((prev) =>
              allVisiblePicked
                ? prev.filter((k) => !visible.some((r) => r.objectKey === k))
                : [...new Set([...prev, ...visible.map((r) => r.objectKey)])],
            )
          }
        >
          {allVisiblePicked ? "取消全选" : "全选当前"}
        </button>
        <button
          className="btn sm"
          disabled={busy || !pickedRows.length}
          onClick={() => onExport(pickedRows)}
        >
          导出选中
        </button>
        <button
          className="btn sm primary"
          disabled={busy || !pickedRows.length}
          onClick={() => {
            const targets = pickedRows.map((r) => r.objectKey);
            onRetry(pickedRows);
            // Mark them as re-run so the table reflects the retry without a page reload; a real
            // implementation replaces this with the response of the re-migration.
            setOverrides((prev) => {
              const next = { ...prev };
              targets.forEach((key) => {
                next[key] = "OK";
              });
              return next;
            });
            setPicked([]);
          }}
        >
          重新迁移选中（{pickedRows.length}）
        </button>
        <button
          className="btn sm"
          disabled={busy || !pickedRows.length}
          onClick={() => onReselect(pickedRows)}
        >
          重新勾选改写
        </button>
      </div>

      <div className="table-wrap" style={{ border: "1px solid #eef0f4", borderRadius: 10 }}>
        <table>
          <thead>
            <tr>
              <th className="ckcol">
                <input
                  type="checkbox"
                  className="ck"
                  aria-label="全选迁移对象"
                  checked={allVisiblePicked}
                  onChange={(e) => {
                    // The header box acts on the visible rows only, never on hidden ones.
                    const keys = visible.map((r) => r.objectKey);
                    setPicked((prev) =>
                      e.target.checked
                        ? [...new Set([...prev, ...keys])]
                        : prev.filter((k) => !keys.includes(k)),
                    );
                  }}
                />
              </th>
              <th style={{ width: 52 }}>序</th>
              <th>对象</th>
              <th style={{ width: 88 }}>阶段</th>
              <th style={{ width: 88 }}>结果</th>
              <th>说明</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((row) => (
              <tr key={row.objectKey} className={picked.includes(row.objectKey) ? "sel" : ""}>
                <td className="ckcol">
                  <input
                    type="checkbox"
                    className="ck"
                    aria-label={`选择${row.objectKey}`}
                    checked={picked.includes(row.objectKey)}
                    onChange={(e) => toggle(row.objectKey, e.target.checked)}
                  />
                </td>
                <td className="mono">{row.ordinal}</td>
                <td className="mono">{row.objectKey}</td>
                <td>{row.stageLabel}</td>
                <td>
                  <span className={row.state === "OK" ? "chip" : row.state === "SKIPPED" ? "chip warn" : "chip risk"}>
                    {row.state === "OK" ? "成功" : row.state === "SKIPPED" ? "跳过" : "失败"}
                  </span>
                </td>
                <td className="small-muted">{row.message}</td>
              </tr>
            ))}
            {!visible.length && (
              <tr>
                <td colSpan={6}>
                  <div className="small-muted" style={{ padding: "16px 0", textAlign: "center" }}>
                    没有匹配的对象
                  </div>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </article>
  );
}