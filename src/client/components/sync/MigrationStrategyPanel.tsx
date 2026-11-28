import React from "react";
import type {
  MigrationMode,
  MigrationStrategy,
  RuntimeOptions,
  StrategyKind,
} from "../../syncClient.ts";

const STRATEGIES: {
  id: StrategyKind;
  name: string;
  note: string;
}[] = [
  { id: "SINGLE", name: "单表串行", note: "每张表一个 reader，按表顺序搬运" },
  {
    id: "AUTO",
    name: "自动分片",
    note: "按对象主键/索引与数据量自动决定分片键、分片数和是否降级",
  },
];

const PARTITION_MODES = [
  {
    id: "PARENT_WHOLE",
    name: "父表整体读取",
    note: "按逻辑父表一次性读取全部子分区",
  },
];

export function MigrationStrategyPanel({
  mode,
  strategy,
  runtime,
  onStrategy,
  onRuntime,
}: {
  mode: MigrationMode;
  strategy: MigrationStrategy;
  runtime: RuntimeOptions;
  onStrategy: (next: Partial<MigrationStrategy>) => void;
  onRuntime: (next: Partial<RuntimeOptions>) => void;
}) {
  if (mode === "CDC") return <p className="hint">实时 CDC 使用下方的捕获与位点配置</p>;

  return (
    <div className="sy-strategy">
      {mode === "CONDITION_INCREMENTAL" && (
        <p className="hint">
          单次执行固定条件；在对象组配置筛选字段和写入方式。
        </p>
      )}
      <div className="sy-strategy-grid">
        {STRATEGIES.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`sy-strategy-card ${strategy.kind === item.id ? "on" : ""}`}
            onClick={() => onStrategy({ kind: item.id })}
          >
            <span className="name">{item.name}</span>
            <span className="note">{item.note}</span>
            {strategy.kind === item.id && (
              <span className="chip brand">当前</span>
            )}
          </button>
        ))}
      </div>

      <div className="grid2" style={{ marginTop: 14 }}>
        {strategy.kind !== "SINGLE" && (
          <div className="field">
            <label htmlFor="mtMaxSplits">最大分片数</label>
            <input
              id="mtMaxSplits"
              type="number"
              min={2}
              max={8}
              value={strategy.maxSplits}
              onChange={(event) =>
                onStrategy({
                  maxSplits: Number(event.target.value),
                })
              }
            />
          </div>
        )}
        <div className="field">
          <label htmlFor="mtPartitionMode">分区表策略</label>
          <select
            id="mtPartitionMode"
            value={strategy.partitionMode ?? "PARENT_WHOLE"}
            onChange={(event) =>
              onStrategy({ partitionMode: event.target.value })
            }
          >
            {PARTITION_MODES.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name} · {item.note}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="sy-strategy-note" style={{ marginTop: 12 }}>
        普通大表与分区表按规模分片；优先整数主键或非空唯一键，否则按源库选择哈希分桶。无需指定字段。
      </div>

      <div className="grid2">
        <div className="field">
          <label>每片行数阈值</label>
          <input
            aria-label="每片行数阈值"
            type="number"
            min={1000}
            max={100000000}
            value={strategy.splitSizeRows ?? 5000000}
            onChange={(e) => onStrategy({ splitSizeRows: +e.target.value })}
          />
        </div>
        <div className="field">
          <label>每片大小（MiB）</label>
          <input
            aria-label="每片大小阈值"
            type="number"
            min={1}
            max={2047}
            value={Math.round((strategy.splitSizeBytes ?? 536870912) / 1048576)}
            onChange={(e) =>
              onStrategy({ splitSizeBytes: +e.target.value * 1048576 })
            }
          />
        </div>
      </div>
      <RuntimeRow runtime={runtime} onRuntime={onRuntime} singleSplit={false} />
    </div>
  );
}

function RuntimeRow({
  runtime,
  onRuntime,
  singleSplit,
}: {
  runtime: RuntimeOptions;
  onRuntime: (next: Partial<RuntimeOptions>) => void;
  singleSplit: boolean;
}) {
  return (
    <div className="sy-runtime-row">
      <div className="field">
        <label htmlFor="mtConcurrency">并发</label>
        <input
          id="mtConcurrency"
          type="number"
          min={1}
          max={4}
          value={runtime.concurrency}
          onChange={(event) =>
            onRuntime({ concurrency: Number(event.target.value) })
          }
        />
      </div>
      <div className="field">
        <label htmlFor="mtBatchRows">批写行数</label>
        <input
          id="mtBatchRows"
          type="number"
          min={1}
          max={10000}
          value={runtime.batchRows}
          onChange={(event) =>
            onRuntime({ batchRows: Number(event.target.value) })
          }
        />
      </div>
      <div className="sy-inline-note">
        {singleSplit
          ? "当前模式固定单分片；并发只影响表间并行"
          : "无合适分片键时自动降级单 reader，并在预检中说明"}
      </div>
    </div>
  );
}
