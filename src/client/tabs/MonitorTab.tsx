import React, { useCallback, useEffect, useState } from "react";
import { MonitorV6Demo } from "../components/MonitorV6Demo.tsx";
import { request, type Row } from "../api.ts";
import { useStreamEvent } from "../eventStream.ts";
import type { WorkspaceState } from "../useWorkspace.tsx";
import { Empty } from "../components/shared.tsx";
import type { AlertEvent, AlertLevel, BackupDay } from "../components/MonitorV6Demo.tsx";
import type { AasSeries, Rollup, Sample } from "../monitorData.ts";

/** Range keys the view offers, with the span each one means in hours. */
const RANGES: Record<string, number> = {
  "15m": 0.25,
  "1h": 1,
  "6h": 6,
  "24h": 24,
  "7d": 168,
};

/**
 * Raw samples are kept for the retention window (7 days by default), so a longer trend can only come from
 * the hourly rollup. This threshold decides which endpoint a range reads from.
 */
const RAW_RETENTION_HOURS = 168;

/**
 * The monitor workspace only serves datasources whose monitoring switch is on in the datasource page.
 * Disabled sources are never selectable here and never sampled by the backend, and every number shown comes
 * from the real sampling API — a panel with no data says why instead of drawing a demo curve.
 */
export function MonitorTab({ state }: { state: WorkspaceState }) {
  const [picked, setPicked] = useState("");
  const [range, setRange] = useState("1h");
  const [samples, setSamples] = useState<Sample[]>([]);
  const [rollups, setRollups] = useState<Rollup[]>([]);
  const [aas, setAas] = useState<AasSeries | null>(null);
  const [alerts, setAlerts] = useState<AlertEvent[]>([]);
  const [levels, setLevels] = useState<AlertLevel[]>([]);
  const [backups, setBackups] = useState<BackupDay[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const enabled = state.sources.filter((s) => state.monitorOn[s.id]);
  const current = enabled.find((s) => s.id === picked) ?? enabled[0];
  const health = current ? state.monitorHealth[current.id] : undefined;
  const status = health ?? { label: "等待首轮采集", cls: "warn" };

  const hours = RANGES[range] ?? 1;
  // Beyond the raw retention window the rollup is the only source that can answer.
  const useRollup = hours > RAW_RETENTION_HOURS;

  const load = useCallback(async () => {
    if (!current) return;
    setLoading(true);
    setError("");
    // AAS reads the same window through its own endpoint, so start it before the main chart request to
    // keep the two concurrent. A failure resets only this block: a missing AAS curve must not blank the
    // panels that already loaded.
    const aasRequest = request<AasSeries>(`/monitor/${current.id}/aas?range=${range}`).catch(() => null);
    setAas(null);
    try {
      if (useRollup) {
        const rows = await request<Rollup[]>(
          `/monitor/${current.id}/rollups?days=${Math.ceil(hours / 24)}`,
        );
        setRollups(rows);
        setSamples([]);
      } else {
        // `range` is translated to a `since` bound server-side, so the page and the API cannot disagree
        // about what "last hour" means.
        const rows = await request<Sample[]>(`/monitor/${current.id}/history?range=${range}`);
        setSamples(rows);
        setRollups([]);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "读取监控数据失败");
      setSamples([]);
      setRollups([]);
    } finally {
      setLoading(false);
    }
    setAas(await aasRequest);
    // Alerts are instance-scoped and independent of the chart range, so a failure here must not blank the
    // charts that already loaded.
    try {
      setAlerts(await request<AlertEvent[]>(`/alerts?datasourceId=${current.id}&limit=50`));
    } catch {
      setAlerts([]);
    }
    // Rule water levels come from the latest sample and stay meaningful even with zero events.
    try {
      setLevels(await request<AlertLevel[]>(`/monitor/${current.id}/alert-levels`));
    } catch {
      setLevels([]);
    }
    // Logical-backup records are external to the DB; an empty timeline is reported honestly.
    try {
      setBackups(await request<BackupDay[]>(`/backups/timeline?datasourceId=${current.id}`));
    } catch {
      setBackups([]);
    }
  }, [current, range, useRollup, hours]);

  useEffect(() => {
    void load();
  }, [load]);

  // 实时流驱动刷新：调度器采样或新告警落地后合并一次重载（1s 防抖），
  // 手动“刷新”按钮仍然保留，用于立即强制采样。
  const [streamTick, setStreamTick] = useState(0);
  useStreamEvent("monitor.sample", () => setStreamTick((t) => t + 1));
  useStreamEvent("monitor.alert", () => setStreamTick((t) => t + 1));
  useEffect(() => {
    if (streamTick === 0) return;
    const timer = setTimeout(() => void load(), 1000);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [streamTick]);

  const refresh = useCallback(async () => {
    if (!current) return;
    // A manual sample makes the refresh button mean something: ask the backend to read the instance now,
    // then reload so the new point is visible immediately.
    try {
      await request<Row>(`/monitor/${current.id}/sample`, "POST", {});
    } catch {
      // A failed sample surfaces through the reload below as quality=FAILED in the payload.
    }
    await load();
  }, [current, load]);

  /** Records that a human has seen an alert. The backend refuses to resolve it from here on purpose. */
  const acknowledge = useCallback(
    async (id: string) => {
      await request(`/alerts/${id}/ack`, "POST", { operator: "local-operator" });
      setAlerts(await request<AlertEvent[]>(`/alerts?datasourceId=${current?.id}&limit=50`));
    },
    [current],
  );

  // Nothing to choose from means nothing to switch: an empty picker is just a dead control on screen, so
  // the toolbar itself is dropped and the hint below carries the whole message.
  const lead = current ? (
    <>
      <label>
        实例/数据库
        <select
          value={current.id}
          onChange={(e) => setPicked(e.target.value)}
          aria-label="实例/数据库"
        >
          {enabled.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name} · {s.databaseName || s.type}
            </option>
          ))}
        </select>
      </label>
      <span className={`chip ${status.cls}`}>{status.label}</span>
    </>
  ) : null;

  if (!current)
    return (
      <Empty>
        没有开启监控的实例/数据库：请先在数据源页面打开对应行的「监控」开关，
        开启后该实例/数据库才能在此被检索并进行指标采集
      </Empty>
    );

  return (
    <>
      {error && (
        <div className="ins-hint" role="status">
          {error}
        </div>
      )}
      <MonitorV6Demo
        leading={lead}
        samples={samples}
        rollups={rollups}
        aas={aas}
        range={range}
        onRangeChange={setRange}
        loading={loading}
        onRefresh={() => void refresh()}
        usingRollup={useRollup}
        alerts={alerts}
        alertLevels={levels}
        backupTimeline={backups}
        onAcknowledge={acknowledge}
      />
    </>
  );
}