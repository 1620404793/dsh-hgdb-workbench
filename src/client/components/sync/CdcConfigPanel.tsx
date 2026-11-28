import React, { useEffect, useState } from "react";
import type { CdcOptions, CdcTableOptions, RuntimeOptions } from "../../syncClient.ts";

export const DEFAULT_CDC: CdcOptions = {
  startMode: "INITIAL",
  checkpointIntervalMs: 30000,
  checkpointTimeoutMs: 120000,
  snapshotSplitSize: 8096,
  snapshotFetchSize: 1024,
  flushIntervalMs: 1000,
  heartbeatIntervalMs: 10000,
  heapMb: 1024,
  sourceExactlyOnce: false,
  replicaIdentityFull: true,
  baselineConfirmed: false,
  schemaChangePolicy: "STOP",
};

export function normalizeCdc(value?: CdcOptions | null): CdcOptions {
  const startMode = value?.startMode === "CURRENT" ? "LATEST"
    : value?.startMode === "CHECKPOINT" ? "INITIAL"
    : value?.startMode ?? "INITIAL";
  return { ...DEFAULT_CDC, ...value, startMode };
}

const guides: Record<string, { title: string; text: string }> = {
  MYSQL: { title: "Binlog", text: "ROW / FULL · 独立 server-id · 保留恢复所需日志" },
  POSTGRESQL: { title: "WAL / pgoutput", text: "逻辑复制 · 专用 slot 与 publication · 检查 REPLICA IDENTITY" },
  HGDB: { title: "WAL / pgoutput", text: "使用 PostgreSQL 路径；兼容性按版本验证" },
  ORACLE: { title: "Redo / LogMiner", text: "归档与补充日志 · CDB 使用根容器公共账号 · LogMiner 权限" },
  SQLSERVER: { title: "CDC / LSN", text: "数据库及表级 CDC · capture instance · 捕获与清理任务健康" },
};

export function CdcConfigPanel({ value, sourceType, runtime, onChange, onRuntime }: {
  value?: CdcOptions | null;
  sourceType?: string;
  runtime: RuntimeOptions;
  onChange: (next: CdcOptions) => void;
  onRuntime: (next: Partial<RuntimeOptions>) => void;
}) {
  const cdc = normalizeCdc(value);
  const patch = (next: Partial<CdcOptions>) => onChange({ ...cdc, ...next });
  const guide = guides[sourceType ?? ""];
  const number = (label: string, field: keyof CdcOptions, min: number, max: number, factor = 1) => (
    <label className="field" key={field}>
      <span>{label}</span>
      <input aria-label={label} type="number" min={min} max={max}
        value={Number(cdc[field] ?? DEFAULT_CDC[field] ?? min) / factor}
        onChange={(event) => patch({ [field]: Number(event.target.value) * factor })} />
    </label>
  );
  return <div className="cdc-config">
    <div className="cdc-source-guide"><span className="chip brand">{guide?.title ?? "CDC"}</span><span>{guide?.text ?? "选择源数据源查看捕获方式"}</span></div>
    <div className="sy-strategy-grid">
      {[
        ["INITIAL", "快照并持续同步", "同步历史数据，随后持续追踪日志"],
        ["LATEST", "仅追踪新变更", "不补历史数据，需要已有可靠基线"],
      ].map(([id, title, note]) => <button key={id} type="button"
        className={`sy-strategy-card ${cdc.startMode === id ? "on" : ""}`}
        onClick={() => patch({ startMode: id, baselineConfirmed: false })}>
        <span className="name">{title}</span><span className="note">{note}</span>
        {cdc.startMode === id && <span className="chip brand">当前</span>}
      </button>)}
    </div>
    {cdc.startMode === "LATEST" && <label className="cdc-baseline">
      <input type="checkbox" checked={!!cdc.baselineConfirmed} onChange={(e) => patch({ baselineConfirmed: e.target.checked })} />
      已确认目标基线完整，仅同步任务启动后的变更
    </label>}
    <div className="grid2">
      <label className="field"><span>快照并行度</span><input aria-label="CDC 快照并行度" type="number" min={1} max={4} value={runtime.concurrency} onChange={(e) => onRuntime({ concurrency: +e.target.value })} /></label>
      <label className="field"><span>批写行数</span><input aria-label="CDC 批写行数" type="number" min={1} max={10000} value={runtime.batchRows} onChange={(e) => onRuntime({ batchRows: +e.target.value })} /></label>
      {number("检查点间隔（秒）", "checkpointIntervalMs", 5, 3600, 1000)}
      {number("批写刷新间隔（毫秒）", "flushIntervalMs", 100, 60000)}
      {number("快照分片行数", "snapshotSplitSize", 1, 1000000)}
      {number("快照批取行数", "snapshotFetchSize", 1, 100000)}
    </div>
    {/* Publication 提到主面板：它决定捕获哪些对象，是最常需要确认的一项。
        放在「高级配置」里会让用户找不到，正是先前那个死锁的一部分。
        sourceType 尚未解析时也显示——它是 PG 路径的关键配置，宁可见而不用，也不要藏起来。 */}
    {(["POSTGRESQL", "HGDB"].includes(sourceType ?? "") || !sourceType) && <div className="grid2 cdc-publication">
      <label className="field">
        <span>Publication</span>
        <input aria-label="CDC publication" value={cdc.publicationName ?? ""}
          placeholder="留空自动创建"
          onChange={(e) => patch({ publicationName: e.target.value })} />
      </label>
      <label className="field">
        <span>复制槽</span>
        <input aria-label="CDC 复制槽" value={cdc.slotName ?? ""}
          placeholder="留空自动分配"
          onChange={(e) => patch({ slotName: e.target.value })} />
      </label>
      <p className="hint cdc-publication-hint">
        留空时按任务生成固定名称，确定对象后自动创建并补齐；也可填写已存在的 Publication。
      </p>
    </div>}
    <details className="cdc-advanced"><summary>高级配置</summary>
      <div className="grid2">
        {number("检查点超时（秒）", "checkpointTimeoutMs", 10, 7200, 1000)}
        {number("心跳间隔（秒）", "heartbeatIntervalMs", 1, 3600, 1000)}
        {number("Runner 堆内存（MiB）", "heapMb", 512, 8192)}
        {sourceType === "MYSQL" && <label className="field"><span>server-id / 范围</span><input aria-label="CDC server-id" value={cdc.serverId ?? ""} placeholder="留空由后端分配" onChange={(e) => patch({ serverId: e.target.value })} /></label>}
        {sourceType === "ORACLE" && <>
          <label className="field"><span>CDB 根服务</span><input aria-label="CDC Oracle CDB 服务" value={cdc.oracleCdbService ?? ""} placeholder="例如 XE；非 CDB 留空" onChange={(e) => patch({ oracleCdbService: e.target.value })} /></label>
          <label className="field"><span>PDB 名称</span><input aria-label="CDC Oracle PDB 名称" value={cdc.oraclePdbName ?? ""} placeholder="例如 XEPDB1" onChange={(e) => patch({ oraclePdbName: e.target.value })} /></label>
        </>}
      </div>
      <label className="cdc-check"><input type="checkbox" checked={!!cdc.sourceExactlyOnce} onChange={(e) => patch({ sourceExactlyOnce: e.target.checked })} />源快照去重 <span className="hint">增加缓冲开销，不代表端到端 Exactly Once</span></label>
      {["POSTGRESQL", "HGDB"].includes(sourceType ?? "") && <label className="cdc-check"><input type="checkbox" checked={cdc.replicaIdentityFull !== false} onChange={(e) => patch({ replicaIdentityFull: e.target.checked })} />要求 REPLICA IDENTITY FULL</label>}
      <p className="hint">源库日志须提前配置。目标结构由管理员维护。</p>
    </details>
    <p className="hint">分片仅用于初始快照，分片键在对象组配置；日志阶段按实际键保持事件顺序。</p>
  </div>;
}

export function CdcTablePanel({ value, sourceType, onChange }: {
  value?: CdcTableOptions; sourceType?: string; onChange: (value: CdcTableOptions) => void;
}) {
  const cdc = value ?? {};
  const [keys, setKeys] = useState((cdc.keyColumns ?? []).join(", "));
  useEffect(() => { setKeys((cdc.keyColumns ?? []).join(", ")); }, [JSON.stringify(cdc.keyColumns)]);
  const patch = (next: Partial<CdcTableOptions>) => onChange({ ...cdc, ...next });
  return <details className="cdc-object-config" open>
    <summary>对象 CDC 配置</summary>
    <div className="grid2">
      <label className="field"><span>实际唯一键</span><input aria-label="CDC 实际唯一键" value={keys} placeholder="自动识别主键；复合键用逗号分隔" onChange={(e) => setKeys(e.target.value)} onBlur={() => patch({ keyColumns: keys.split(",").map((v) => v.trim()).filter(Boolean) })} /></label>
      <label className="field"><span>快照分片列</span><input aria-label="CDC 快照分片列" value={cdc.snapshotSplitColumn ?? ""} placeholder="自动选择可用唯一键" onChange={(e) => patch({ snapshotSplitColumn: e.target.value })} /></label>
      {sourceType === "SQLSERVER" && <label className="field"><span>Capture instance</span><input aria-label="CDC capture instance" value={cdc.captureInstance ?? ""} placeholder="使用连接器发现的实例" onChange={(e) => patch({ captureInstance: e.target.value })} /></label>}
      {["POSTGRESQL", "HGDB"].includes(sourceType ?? "") && <label className="field"><span>预期 REPLICA IDENTITY</span><select aria-label="CDC replica identity" value={cdc.replicaIdentity ?? "DEFAULT"} onChange={(e) => patch({ replicaIdentity: e.target.value as CdcTableOptions["replicaIdentity"] })}><option value="DEFAULT">遵循任务配置</option><option value="FULL">FULL</option><option value="INDEX">INDEX</option></select></label>}
      {sourceType === "ORACLE" && <label className="field"><span>预期补充日志</span><select aria-label="CDC supplemental logging" value={cdc.supplementalLogging ?? "DEFAULT"} onChange={(e) => patch({ supplementalLogging: e.target.value as CdcTableOptions["supplementalLogging"] })}><option value="DEFAULT">自动检查</option><option value="KEY">键列</option><option value="ALL">全部列</option></select></label>}
    </div>
    <p className="hint">更新与删除依赖真实非空唯一键。键列必须保留映射；字段名不要求为 ID。</p>
  </details>;
}
