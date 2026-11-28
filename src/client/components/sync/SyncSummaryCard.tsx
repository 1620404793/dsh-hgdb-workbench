/**
 * 同步页概览卡：运行环境（跨平台主机指标）+ 任务数量/结果/类型分布。
 *
 * 数值全部来自 GET /sync/summary 的真实聚合；平台不支持的指标（CPU 负载、内存等
 * 在非 HotSpot JVM 或计数器不可用时为 null）显示「—」，前端不编造、不估算。
 * 约 15 秒自刷新一次；任务变化由 refreshToken 触发，与列表刷新共用节奏。
 */
import { useStreamEvent, useStreamState } from "../../eventStream.ts";
import React, { useEffect, useState } from "react";
import { getSyncSummary, type SyncSummary } from "../../syncClient.ts";

const RUNNING_STATUSES = ["QUEUED", "RUNNING", "STREAMING", "VERIFYING"];

const MODE_CARDS: { key: string; label: string; tone: string }[] = [
  { key: "FULL", label: "全量", tone: "mode-full" },
  { key: "CONDITION_INCREMENTAL", label: "条件增量", tone: "mode-incr" },
  { key: "CDC", label: "CDC", tone: "mode-cdc" },
];

function gib(bytes: number | null) {
  return bytes == null ? "—" : `${(bytes / 2 ** 30).toFixed(1)} GB`;
}

function pct(load: number | null) {
  return load == null ? "—" : `${Math.round(load * 100)}%`;
}

/** Java 的 os.name 取值偏长，展示层收敛成常见名称，保留原始值只做 title。 */
function osLabel(name: string): string {
  const trimmed = name.trim();
  return /^mac os x/i.test(trimmed)
    ? trimmed.replace(/^mac os x/i, "macOS")
    : trimmed;
}

/** 线性图标：细线 + 统一 24 视窗，和界面其它科技感色块保持一致。 */
function Icon({
  name,
}: {
  name: "system" | "cpu" | "memory" | "jvm" | "task";
}) {
  const common = {
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.7,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };
  switch (name) {
    case "system":
      return (
        <svg {...common}>
          <rect x="3" y="4" width="18" height="12" rx="2" />
          <path d="M8 20h8M12 16v4" />
        </svg>
      );
    case "cpu":
      return (
        <svg {...common}>
          <rect x="6" y="6" width="12" height="12" rx="2" />
          <path d="M9 1v3M15 1v3M9 20v3M15 20v3M1 9h3M1 15h3M20 9h3M20 15h3" />
          <rect x="10" y="10" width="4" height="4" rx="1" />
        </svg>
      );
    case "memory":
      return (
        <svg {...common}>
          <rect x="3" y="7" width="18" height="10" rx="2" />
          <path d="M7 7V4M12 7V4M17 7V4M7 20v-3M12 20v-3M17 20v-3" />
          <path d="M7 11h3M13 11h4" />
        </svg>
      );
    case "jvm":
      return (
        <svg {...common}>
          <path d="M12 2.5 20.5 7v10L12 21.5 3.5 17V7z" />
          <path d="M12 7.5 16.5 10v4.5L12 17l-4.5-2.5V10z" />
        </svg>
      );
    default:
      return (
        <svg {...common}>
          <circle cx="5" cy="6" r="2" />
          <circle cx="5" cy="18" r="2" />
          <circle cx="19" cy="12" r="2" />
          <path d="M7 6h5a3 3 0 0 1 3 3v1M7 18h5a3 3 0 0 0 3-3v-1" />
        </svg>
      );
  }
}

export function SyncSummaryCard({ refreshToken }: { refreshToken?: number }) {
  const [summary, setSummary] = useState<SyncSummary | null>(null);
  const [error, setError] = useState("");

  const [eventTick, bump] = useState(0);
  const connected = useStreamState();
  useStreamEvent("sync.task", (raw) => {
    const r = raw as { type?: string };
    if (r.type !== "OBJECT_PROGRESS") bump((n) => n + 1);
  });
  useEffect(() => {
    let live = true;
    async function load() {
      try {
        const data = await getSyncSummary();
        if (live) {
          setSummary(data);
          setError("");
        }
      } catch (failure) {
        if (live) setError((failure as Error).message);
      }
    }
    void load();

    return () => {
      live = false;
    };
  }, [refreshToken, eventTick, connected]);

  const host = summary?.host;
  const tasks = summary?.tasks;
  const byStatus = tasks?.byStatus ?? {};
  const byMode = tasks?.byMode ?? {};
  const running = RUNNING_STATUSES.reduce(
    (sum, key) => sum + (byStatus[key] ?? 0),
    0,
  );
  const availableMem = host?.memAvailableBytes ?? host?.memFreeBytes ?? null;
  const usedMem =
    host?.memTotalBytes != null && availableMem != null
      ? Math.max(0, host.memTotalBytes - availableMem)
      : null;
  const osLine = host
    ? [host.osName, host.osVersion].filter(Boolean).join(" ")
    : "";

  return (
    <div className="card sum-card">
      {summary ? (
        <div className="sum-grid">
          <section className="sum-section">
            <div className="sum-h">
              <span className="sum-h-icon env">
                <Icon name="system" />
              </span>
              <span className="sum-h-title">运行环境</span>
              <span className="sum-live">
                <i />
                LIVE
              </span>
            </div>
            <div className="sum-metrics">
              <div className="sum-tile sys">
                <span className="sum-ico">
                  <Icon name="system" />
                </span>
                <div className="sum-tile-body">
                  <span className="sum-k">
                    系统
                    <em className="sum-chip">{host?.osArch ?? "—"}</em>
                  </span>
                  <b title={`${osLine} · ${host?.osArch ?? ""}`}>
                    {osLine ? osLabel(osLine) : "—"}
                  </b>
                </div>
              </div>
              <div className="sum-tile cpu">
                <span className="sum-ico">
                  <Icon name="cpu" />
                </span>
                <div className="sum-tile-body">
                  <span className="sum-k">CPU</span>
                  <b>
                    {host?.cpuCores ?? "—"}
                    <small>核 · {pct(host?.cpuLoad ?? null)}</small>
                  </b>
                </div>
              </div>
              <div className="sum-tile mem">
                <span className="sum-ico">
                  <Icon name="memory" />
                </span>
                <div className="sum-tile-body">
                  <span className="sum-k">内存</span>
                  <b
                    title={`可用 ${gib(availableMem)} · 空闲 ${gib(host?.memFreeBytes ?? null)} · 总量 ${gib(host?.memTotalBytes ?? null)}`}
                  >
                    {usedMem == null ? "—" : gib(usedMem)}
                    <small>/ {gib(host?.memTotalBytes ?? null)}</small>
                  </b>
                </div>
              </div>
              <div className="sum-tile jvm">
                <span className="sum-ico">
                  <Icon name="jvm" />
                </span>
                <div className="sum-tile-body">
                  <span className="sum-k">JVM 堆</span>
                  <b>
                    {gib(host?.jvmUsedHeapBytes ?? null)}
                    <small>/ {gib(host?.jvmMaxHeapBytes ?? null)}</small>
                  </b>
                </div>
              </div>
            </div>
          </section>
          <section className="sum-section">
            <div className="sum-h">
              <span className="sum-h-icon task">
                <Icon name="task" />
              </span>
              <span className="sum-h-title">迁移任务</span>
              <span className={running > 0 ? "sum-live active" : "sum-live"}>
                <i />
                {running > 0 ? `${running} RUNNING` : "IDLE"}
              </span>
            </div>
            <div className="sum-stats">
              <div className="sum-stat total">
                <span className="sum-k">总数</span>
                <b>{tasks?.total ?? "—"}</b>
              </div>
              <div className="sum-stat ok">
                <span className="sum-k">成功</span>
                <b>{byStatus.SUCCEEDED ?? 0}</b>
              </div>
              <div className="sum-stat danger">
                <span className="sum-k">失败</span>
                <b>{byStatus.FAILED ?? 0}</b>
              </div>
              {MODE_CARDS.map((mode) => (
                <div key={mode.key} className={`sum-stat ${mode.tone}`}>
                  <span className="sum-k">{mode.label}</span>
                  <b>{byMode[mode.key] ?? 0}</b>
                </div>
              ))}
            </div>
          </section>
        </div>
      ) : (
        <div className="sum-line">{error ? "—" : "加载中…"}</div>
      )}
      {error && <div className="sum-err">指标加载失败：{error}</div>}
    </div>
  );
}
