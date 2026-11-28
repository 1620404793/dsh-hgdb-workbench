import React, { useEffect, useState } from "react";
import { request } from "../../api.ts";
import { EChart } from "../charts.tsx";
import { Pager, qs, show, type EvidenceRow, type PageResult } from "./SyncEvidence.tsx";

const phases: Record<string, string> = {
  PREPARING: "初始化", STARTING: "启动中", INITIALIZING: "初始化", SNAPSHOT: "初始快照",
  BACKFILL: "补齐变更", STREAMING: "持续运行", RUNNING: "运行中",
  PAUSED: "已暂停", RECOVERING: "恢复中", FAILED: "失败", CANCELLED: "已停止",
};
const health: Record<string, string> = {
  HEALTHY: "运行正常", IDLE: "空闲正常", LAGGING: "存在积压", RECONNECTING: "重连中",
  UNKNOWN: "待观测", UNRESPONSIVE: "采样停滞", FAILED: "需处理", STOPPED: "已停止", STARTING: "启动中",
};
export const metricText = (value: unknown, suffix = "") =>
  typeof value === "number" && Number.isFinite(value) ? `${value.toLocaleString("zh-CN", { maximumFractionDigits: 1 })}${suffix}` : "—";

export function CdcExecutionPanel({ cdc = {}, base, tick, connected, report = false }: {
  cdc?: EvidenceRow; base: string; tick: number; connected: boolean; report?: boolean;
}) {
  const [tab, setTab] = useState("运行概览");
  const checkpoint = cdc.checkpoint ?? {};
  const currentPhase = String(cdc.phase ?? "");
  const stageIndex = ["PREPARING", "SNAPSHOT", "BACKFILL", "TRACKING"].indexOf(currentPhase);
  const [metrics, setMetrics] = useState<EvidenceRow[]>([]);
  useEffect(() => {
    if (tab !== "运行概览") return;
    let active = true;
    void request<PageResult>(`${base}/cdc/samples?page=0&pageSize=50`)
      .then((response) => { if (active) setMetrics([...response.items].reverse()); })
      .catch(() => { if (active) setMetrics([]); });
    return () => { active = false; };
  }, [base, tab, Math.trunc(tick / 5)]);
  const chart = (fields: string[], names: string[], unit: string) => metrics.some((r: EvidenceRow) => fields.some((field) => typeof r[field] === "number"))
    ? <EChart height={190} option={{ tooltip: { trigger: "axis" }, legend: { bottom: 0 }, grid: { top: 16, left: 45, right: 16, bottom: 50 }, xAxis: { type: "category", data: metrics.map((r: EvidenceRow) => r.observedAt) }, yAxis: { type: "value", name: unit }, series: fields.map((field, i) => ({ type: "line", name: names[i], showSymbol: false, connectNulls: false, data: metrics.map((r: EvidenceRow) => typeof r[field] === "number" ? r[field] : null) })) }} />
    : <div className="cdc-chart-empty">暂无{unit === "ms" ? "延迟" : "读写速率"}历史采样</div>;
  return <section className="cdc-runtime" aria-label="CDC 实时运行">
    {/*
      分区结构：头部 + 阶段条 + 指标卡 + 检查点条固定常驻，只让下方视图区滚动。
      原因：CDC 面板内容很高，整块滚动时状态指标和阶段条会滚出视野，
      用户在看图表时看不到「现在处于哪个阶段、延迟多少」，等于把最需要对照
      的两块信息拆开了。这里把它们钉住，滚动只发生在标签页内容区。
    */}
    <div className="cdc-pinned">
      <div className="cdc-runtime-head">
        <div><span className="cdc-live-dot" data-live={connected} /><b>{report ? "CDC 运行报告" : "实时迁移"}</b><span className="chip brand">{phases[currentPhase] ?? (currentPhase || "待观测")}</span><span className={`chip ${cdc.health === "FAILED" ? "danger" : "ghost"}`}>{health[cdc.health] ?? cdc.health ?? "待观测"}</span></div>
        <span className="hint">{connected ? "实时连接" : "正在重连"} · 采样 {show(cdc.observedAt)}</span>
      </div>
      {stageIndex >= 0 && <div className="cdc-stages">
        {["初始化", "初始快照", "补齐变更", "持续同步"].map((stage, i) => <div key={stage} className={stageIndex === i ? "active" : stageIndex > i ? "done" : ""}><span>{stageIndex > i ? "✓" : i + 1}</span><b>{stage}</b></div>)}
      </div>}
      <div className="cdc-metrics" title="累计观测事件包含快照、更新前后镜像及恢复重放，不等于目标表行数">
        {[
          ["读取速率", metricText(cdc.readRate, " 事件/s")],
          ["写入速率", metricText(cdc.writeRate, " 事件/s")],
          ["提交延迟", metricText(cdc.lagMs, " ms")],
          ["已读取事件", metricText(cdc.readEvents)],
          ["已写入事件", metricText(cdc.writeEvents)],
          ["提交确认事件", metricText(cdc.commitAckEvents)],
        ].map(([name, value]) => <div className="cdc-metric" key={name}><span>{name}</span><b>{value}</b></div>)}
      </div>
      <div className="cdc-checkpoint-strip"><span>最近检查点</span><b>{show(checkpoint.id)}</b><span>{show(checkpoint.status)}</span><span>完成 {show(checkpoint.completedAt)}</span><span>耗时 {metricText(checkpoint.durationMs, " ms")}</span></div>
      {cdc.latestError && <div role="alert" className="notice danger">{typeof cdc.latestError === "string" ? cdc.latestError : `${cdc.latestError.code ?? "CDC_FAILED"}：${cdc.latestError.message ?? "请查看运行日志"}`}</div>}
      <div className="cdc-tabs" role="tablist" aria-label="CDC 运行视图">
        {["运行概览", "事件控制台", "位点与检查点"].map((name) => <button type="button" role="tab" aria-selected={name === tab} className={name === tab ? "on" : ""} key={name} onClick={() => setTab(name)}>{name}</button>)}
      </div>
    </div>
    {/* 只有这部分滚动：图表、控制台、位点表都放在里面。 */}
    <div className="cdc-scroll">
      {tab === "运行概览" && <div className="cdc-charts"><section><h4>读写速率</h4>{chart(["readRate", "writeRate"], ["读取", "写入"], "事件/s")}</section><section><h4>提交延迟</h4>{chart(["lagMs"], ["延迟"], "ms")}</section></div>}
      {tab === "事件控制台" && <CdcConsole base={base} tick={tick} />}
      {tab === "位点与检查点" && <dl className="v3-kv cdc-position">
        {[["采集位点", cdc.readPosition], ["目标提交位点", cdc.commitPosition], ["可恢复位点", checkpoint.restoreRef], ["检查点", checkpoint.id], ["检查点状态", checkpoint.status], ["完成时间", checkpoint.completedAt], ["进程", typeof cdc.process?.alive === "boolean" ? cdc.process.alive ? "运行中" : "已退出" : null]].map(([name, value]) => <React.Fragment key={name}><dt>{name}</dt><dd>{show(value)}</dd></React.Fragment>)}
      </dl>}
      <p className="hint">日志追踪持续运行，没有最终百分比。写入与检查点确认分别统计；未知指标显示 —。</p>
    </div>
  </section>;
}

export function CdcConsole({ base, tick }: { base: string; tick: number }) {
  const [page, setPage] = useState(0), [size, setSize] = useState(10), [keyword, setKeyword] = useState(""),
    [level, setLevel] = useState(""), [data, setData] = useState<PageResult>(), [error, setError] = useState(""),
    [dark, setDark] = useState(false), [follow, setFollow] = useState(true), [visibleTick, setVisibleTick] = useState(tick);
  useEffect(() => { if (follow) setVisibleTick(tick); }, [tick, follow]);
  useEffect(() => {
    let alive = true;
    const query = new URLSearchParams(qs(page, size, keyword));
    query.set("level", level);
    void request<PageResult>(`${base}/cdc/events?${query}`)
      .then((r) => { if (alive) { setData(r); setPage(r.page); setError(""); } })
      .catch((e) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, [base, page, size, keyword, level, visibleTick]);
  return <section className={`cdc-console ${dark ? "dark" : ""}`} aria-label="CDC 事件控制台">
    <div className="cdc-console-toolbar">
      <input aria-label="CDC 日志检索" placeholder="检索事件 / 对象" value={keyword} onChange={(e) => { setKeyword(e.target.value); setPage(0); }} />
      <select aria-label="CDC 日志级别" value={level} onChange={(e) => { setLevel(e.target.value); setPage(0); }}><option value="">全部级别</option>{["INFO", "WARN", "ERROR"].map((l) => <option key={l}>{l}</option>)}</select>
      <button type="button" className="btn sm" onClick={() => setDark(!dark)}>{dark ? "浅色" : "深色"}</button>
      <label><input type="checkbox" checked={follow} onChange={(e) => { setFollow(e.target.checked); if (e.target.checked) setPage(0); }} />跟随最新</label>
      {!follow && <span className="hint">已暂停展示，迁移继续</span>}
    </div>
    {error && <div role="alert" className="notice danger">{error}</div>}
    <div className="cdc-console-lines" role="log" aria-live="off">
      {data?.items.map((event) => <div className={`cdc-log-line ${String(event.level).toLowerCase()}`} key={event.id}><time>{show(event.occurredAt)}</time><b>{show(event.level)}</b><span title={event.objectId}>{show(event.type)}</span><p>{show(event.message)}</p></div>)}
      {!data?.items.length && !error && <div className="cdc-console-empty">暂无运行事件</div>}
    </div>
    <Pager data={data} page={page} size={size} onPage={(n) => { setFollow(false); setPage(n); }} onSize={setSize} />
    <p className="hint">仅记录运行事件与错误摘要，默认不展示行数据。检索与历史分页由服务端处理。</p>
  </section>;
}
