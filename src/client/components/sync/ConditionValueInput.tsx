import React, { useEffect, useState } from "react";
import { request } from "../../api.ts";
import type { PageResult } from "./SyncEvidence.tsx";

export interface ConditionColumn {
  name: string;
  valueType: "NUMBER" | "DATE" | "DATETIME" | "UNSUPPORTED";
  jdbcType: number;
}
export const conditionTimezone = (zone?: string) =>
  zone?.trim() || "Asia/Shanghai";
export function temporalLimit(zone?: string, now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: conditionTimezone(zone),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const part = (name: string) => parts.find((p) => p.type === name)!.value;
  const today = `${part("year")}-${part("month")}-${part("day")}`;
  const previous = new Date(`${today}T00:00:00Z`);
  previous.setUTCDate(previous.getUTCDate() - 1);
  return previous.toISOString().slice(0, 10);
}
export function inputValue(
  value: string,
  column?: ConditionColumn,
  zone?: string,
) {
  if (column?.valueType !== "DATETIME") return value;
  if (/[zZ]$|[+-]\d{2}:\d{2}$/.test(value)) {
    const parts = new Intl.DateTimeFormat("sv-SE", {
      timeZone: conditionTimezone(zone),
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).format(new Date(value));
    // Preserve fractional precision when displaying a historical offset value.
    return parts.replace(" ", "T") + (value.match(/\.\d+/)?.[0] ?? "");
  }
  return value.replace(" ", "T");
}
export function conditionValueValid(
  value: string,
  column?: ConditionColumn,
  zone?: string,
): boolean {
  if (!column || column.valueType === "UNSUPPORTED" || !value.trim())
    return false;
  if (column.valueType === "NUMBER")
    return (
      [-6, 5, 4, -5].includes(column.jdbcType)
        ? /^[+-]?\d+$/
        : /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/
    ).test(value);
  try {
    const v = inputValue(value, column, zone),
      max = temporalLimit(zone);
    if (column.valueType === "DATE")
      return /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v)) && v <= max;
    return (
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?$/.test(v) &&
      !isNaN(Date.parse(v)) &&
      v.slice(0, 10) <= max
    );
  } catch {
    return false;
  }
}
export function useConditionColumn(
  datasourceId: string | undefined,
  sourceTable: string | undefined,
  field?: string,
) {
  const [state, setState] = useState<{
    column?: ConditionColumn;
    error?: string;
  }>({});
  useEffect(() => {
    let active = true;
    setState({});
    if (!field || !datasourceId || !sourceTable) return;
    const i = sourceTable.indexOf(".");
    void request<PageResult>(
      `/sync/catalog/${datasourceId}/columns?${new URLSearchParams({ page: "0", pageSize: "10", conditionOnly: "true", columnName: field })}`,
      "POST",
      { namespace: sourceTable.slice(0, i), name: sourceTable.slice(i + 1) },
    )
      .then((r) => {
        if (active) {
          const c = r.items.find((c) => c.name === field);
          setState(
            c
              ? { column: c as unknown as ConditionColumn }
              : { error: "条件字段不可用，请重新选择" },
          );
        }
      })
      .catch((e) => {
        if (active) setState({ error: e.message });
      });
    return () => {
      active = false;
    };
  }, [datasourceId, sourceTable, field]);
  return state;
}
export function ConditionValueInput({
  value,
  column,
  timezone,
  onChange,
  label = "增量条件值",
}: {
  value: string;
  column?: ConditionColumn;
  timezone?: string;
  onChange: (value: string) => void;
  label?: string;
}) {
  let max: string | undefined;
  try {
    max =
      temporalLimit(timezone) +
      (column?.valueType === "DATETIME" ? "T23:59:59" : "");
  } catch {
    /* parent disables save */
  }
  return (
    <input
      aria-label={label}
      type={
        column?.valueType === "DATE"
          ? "date"
          : column?.valueType === "DATETIME"
            ? "datetime-local"
            : "text"
      }
      inputMode={column?.valueType === "NUMBER" ? "decimal" : undefined}
      step={column?.valueType === "DATETIME" ? "1" : undefined}
      max={column?.valueType === "NUMBER" ? undefined : max}
      disabled={!column || column.valueType === "UNSUPPORTED"}
      value={inputValue(value, column, timezone)}
      onChange={(e) => {
        let v = e.target.value;
        if (column?.valueType === "DATETIME" && v.length === 16) v += ":00";
        onChange(v);
      }}
      placeholder={column?.valueType === "NUMBER" ? "输入精确数值" : undefined}
    />
  );
}
