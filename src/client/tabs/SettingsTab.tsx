import React, { useMemo, useState } from "react";
import {
  request,
  type ManagedInstances,
  type Retention,
  type RetentionDryRun,
  type RetentionPurge,
} from "../api.ts";
import type { WorkspaceState } from "../useWorkspace.tsx";
import { Empty, Result } from "../components/shared.tsx";

/**
 * Configuration centre.
 *
 * Two ideas shape this page:
 *
 * 1. **One configuration, every governed instance.** Retention, sampling cadence,
 *    thresholds and the cleanup window live in a single revisioned document. The
 *    page therefore never offers per-instance overrides — it only decides *which*
 *    instances the configuration applies to, and states that explicitly.
 * 2. **Nothing claims more than it does.** Values shown are the real ones the
 *    backend will honour; the dry-run is labelled a preview because the platform
 *    does not delete data on a schedule yet.
 */

const retentionFields: {
  key: keyof Retention;
  label: string;
  hint: string;
  min: number;
  max: number;
}[] = [
  {
    key: "rawDays",
    label: "监控原始负载数据",
    hint: "连接、TPS、SQL 采样等原始采样点",
    min: 1,
    max: 365,
  },
  {
    key: "rollupDays",
    label: "监控聚合负载数据",
    hint: "按分钟/小时聚合的趋势数据，不得少于原始天数",
    min: 1,
    max: 1095,
  },
  {
    key: "alertDays",
    label: "告警事件与通知历史",
    hint: "触发、确认、恢复、静默与通知记录",
    min: 1,
    max: 1825,
  },
  {
    key: "inspectionDays",
    label: "巡检报告及关联证据",
    hint: "巡检结果、风险对象与报告版本",
    min: 1,
    max: 1825,
  },
  {
    key: "rewriteDays",
    label: "SQL 改写导出记录",
    hint: "导出的清单记录；DDL 版本与发布证据受保护，永不删除",
    min: 30,
    max: 1825,
  },
  {
    key: "syncLogDays",
    label: "数据同步运行日志",
    hint: "运行指标采样与已结束任务的尝试记录；进行中的任务保留",
    min: 1,
    max: 365,
  },
];

/**
 * The cadence ladders are part of the API response, not a copied constant: an option the backend
 * validator would reject must never appear in a select.
 */
function intervalOptions(options: number[] | undefined, current: number): number[] {
  return options && options.length ? options : [current];
}

function intervalName(seconds: number): string {
  return seconds >= 60 ? `${seconds / 60} 分钟` : `${seconds} 秒`;
}

function intervalLabel(minutes: number): string {
  return minutes >= 60 && minutes % 60 === 0 ? `${minutes / 60} 小时` : `${minutes} 分钟`;
}

export function SettingsTab({ state }: { state: WorkspaceState }) {
  const {
    busy,
    notice,
    setNotice,
    result,
    setResult,
    managed,
    setManaged,
    act,
  } = state;
  const configuration = managed?.configuration;

  // Both halves of the document are edited locally and saved through their own
  // endpoint, so changing a cadence never silently rewrites retention.
  const [retention, setRetention] = useState<Retention>();
  const [collection, setCollection] = useState<Retention>();
  // The inspection plan is its own document section: changing the cadence must not rewrite
  // thresholds or retention, and vice versa.
  const [inspection, setInspection] = useState<{
    scheduleEnabled: boolean;
    intervalMinutes: number;
  }>();
  const draftRetention = retention ?? configuration;
  const draftCollection = collection ?? configuration;
  const draftInspection =
    inspection ??
    (configuration
      ? {
          scheduleEnabled: configuration.inspectionScheduleEnabled ?? true,
          intervalMinutes: configuration.inspectionIntervalMinutes ?? 60,
        }
      : undefined);

  const [dryRun, setDryRun] = useState<RetentionDryRun>();

  const headline = useMemo(
    () => [
      {
        key: "raw",
        label: "监控原始负载保留",
        days: draftRetention?.rawDays,
        hint: "到期后先归档/聚合再清理",
      },
      {
        key: "alert",
        label: "告警事件保留",
        days: draftRetention?.alertDays,
        hint: "包含触发、确认与恢复证据",
      },
      {
        key: "inspection",
        label: "巡检报告保留",
        days: draftRetention?.inspectionDays,
        hint: "报告与证据索引同步管理",
      },
    ],
    [draftRetention],
  );

  /**
   * Saves every dirty section in order, threading the revision returned by each save.
   *
   * <p>Sending the revision captured at render time would make the second save fail with
   * SOURCE_CHANGED whenever retention and collection were edited in one visit — the exact
   * combination the single 保存配置 button invites.
   */
  async function saveAll() {
    await act(async () => {
      let revision = configuration?.revision ?? 0;
      let saved: Retention | undefined;
      if (retention && draftRetention) {
        saved = await request<Retention>("/settings/retention", "PUT", {
          expectedRevision: revision,
          rawDays: draftRetention.rawDays,
          rollupDays: draftRetention.rollupDays,
          alertDays: draftRetention.alertDays,
          inspectionDays: draftRetention.inspectionDays,
          rewriteDays: draftRetention.rewriteDays,
          syncLogDays: draftRetention.syncLogDays,
        });
        revision = saved.revision;
      }
      if (collection && draftCollection) {
        saved = await request<Retention>("/settings/collection", "PUT", {
          expectedRevision: revision,
          sampleIntervalSeconds: draftCollection.sampleIntervalSeconds,
          sqlSampleIntervalSeconds: draftCollection.sqlSampleIntervalSeconds,
          connectionThresholdPercent: draftCollection.connectionThresholdPercent,
          lockWaitsThreshold: draftCollection.lockWaitsThreshold,
          idleTransactionThreshold: draftCollection.idleTransactionThreshold,
          longTransactionSeconds: draftCollection.longTransactionSeconds,
          deadTuplePercent: draftCollection.deadTuplePercent,
          replicationLagSeconds: draftCollection.replicationLagSeconds,
          retentionRunAt: draftCollection.retentionRunAt,
          retentionCycleEnabled: draftCollection.retentionCycleEnabled,
          retentionFailureRetry: draftCollection.retentionFailureRetry,
        });
        revision = saved.revision;
      }
      if (inspection && draftInspection) {
        saved = await request<Retention>("/settings/inspection", "PUT", {
          expectedRevision: revision,
          scheduleEnabled: draftInspection.scheduleEnabled,
          intervalMinutes: draftInspection.intervalMinutes,
        });
      }
      setRetention(undefined);
      setCollection(undefined);
      setInspection(undefined);
      if (managed && saved) setManaged({ ...managed, configuration: saved });
      setNotice("配置已保存，纳管实例统一生效");
    });
  }

  async function preview() {
    await act(async () => {
      const report = await request<RetentionDryRun>(
        "/settings/retention/dry-run",
        "POST",
        {},
      );
      setDryRun(report);
      setResult(undefined);
    });
  }

  /**
   * Reclaims space now instead of waiting for the nightly cycle. The backend applies the same
   * cut-offs and protected classes as the scheduled run, so this cannot delete more than the
   * preview listed.
   */
  async function purge() {
    await act(async () => {
      const outcome = await request<RetentionPurge>("/settings/retention/purge", "POST", {});
      setDryRun(await request<RetentionDryRun>("/settings/retention/dry-run", "POST", {}));
      setNotice(
        `已清理过期记录：采样 ${outcome.monitorSamples} 条、告警 ${outcome.alertEvents} 条、巡检报告 ${outcome.inspectionReports} 条`,
      );
    });
  }

  function patchRetention(patch: Partial<Retention>) {
    if (!draftRetention) return;
    setRetention({ ...draftRetention, ...patch });
  }
  function patchCollection(patch: Partial<Retention>) {
    if (!draftCollection) return;
    setCollection({ ...draftCollection, ...patch });
  }

  if (!draftRetention || !draftCollection || !draftInspection)
    return <Empty>正在读取平台配置…</Empty>;

  const retentionDirty = retention != null;
  const collectionDirty = collection != null;
  const inspectionDirty = inspection != null;
  // The server rejects a rollup window shorter than the raw window; catching it here explains the
  // relationship instead of failing the save with a field-level error.
  const rollupTooShort = draftRetention.rollupDays < draftRetention.rawDays;

  return (
    <article className="cfg">
      <div className="section-head">
        <div>
          <h2>配置中心</h2>
          <p>
            统一管理监控负载、告警事件、巡检报告与采集策略；所有纳入监控或管理的实例共用这一套配置。
          </p>
        </div>
        <div className="cfg-actions">
          <button
            className="primary"
            disabled={
              busy || rollupTooShort || (!retentionDirty && !collectionDirty && !inspectionDirty)
            }
            onClick={() => void saveAll()}
          >
            保存配置
          </button>
          <button type="button" disabled={busy} onClick={() => void preview()}>
            预览清理范围
          </button>
          <button
            type="button"
            className="danger"
            disabled={busy}
            onClick={() => void purge()}
          >
            立即清理
          </button>
        </div>
      </div>

      {notice && (
        // Destructive actions need visible confirmation: a purge that reported nothing on screen
        // looked like it had failed even when it had deleted rows.
        <div className="cfg-notice" role="status">
          {notice}
        </div>
      )}

      <div className="cfg-hero">
        {headline.map((card) => (
          <div className="panel cfg-hero-card" key={card.key}>
            <span className="cfg-hero-label">{card.label}</span>
            <strong className="cfg-hero-value">
              {card.days ?? "—"}
              <em>天</em>
            </strong>
            <span className="cfg-hero-hint">{card.hint}</span>
          </div>
        ))}
      </div>

      <div className="cfg-grid">
        <section className="panel">
          <header className="cfg-panel-head">
            <h3>数据保留周期</h3>
            <span className="chip neutral">统一生效</span>
          </header>
          {retentionFields.map((field) => (
            <label className="v6-setting" key={field.key}>
              <div>
                <strong>{field.label}</strong>
                <small>{field.hint}</small>
              </div>
              <div>
                <input
                  className="v6-day-input"
                  type="number"
                  min={field.min}
                  max={field.max}
                  required
                  disabled={busy}
                  aria-label={`${field.label}（天）`}
                  value={Number(draftRetention[field.key] ?? 0)}
                  onChange={(e) =>
                    patchRetention({ [field.key]: Number(e.target.value) })
                  }
                />
                <span>天</span>
              </div>
            </label>
          ))}
          {rollupTooShort && (
            <div className="cfg-foot-note warn" role="status">
              聚合保留天数不能少于原始采样天数（当前 {draftRetention.rollupDays} &lt;{" "}
              {draftRetention.rawDays}），保存按钮已禁用。
            </div>
          )}
          <div className="cfg-foot-note">
            平台审计、审批以及法定留档记录不应被普通数据保留设置直接删除；生产环境需独立保留策略与权限校验。
          </div>
        </section>

        <section className="panel">
          <header className="cfg-panel-head">
            <h3>采集与清理策略</h3>
            <span className="chip blue">可配置</span>
          </header>

          <div className="v6-setting">
            <div>
              <strong>核心指标采集周期</strong>
              <small>数据库健康度、TPS、连接和锁等待</small>
            </div>
            <div>
              <select
                aria-label="核心指标采集周期"
                disabled={busy}
                value={draftCollection.sampleIntervalSeconds}
                onChange={(e) =>
                  patchCollection({
                    sampleIntervalSeconds: Number(e.target.value),
                  })
                }
              >
                {intervalOptions(
                  configuration?.sampleIntervalOptions,
                  draftCollection.sampleIntervalSeconds,
                ).map((seconds) => (
                  <option key={seconds} value={seconds}>
                    {intervalName(seconds)}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="v6-setting">
            <div>
              <strong>SQL 统计采集周期</strong>
              <small>pg_stat_statements 等累计视图，不等同于 SQL 日志</small>
            </div>
            <div>
              <select
                aria-label="SQL 统计采集周期"
                disabled={busy}
                value={draftCollection.sqlSampleIntervalSeconds}
                onChange={(e) =>
                  patchCollection({
                    sqlSampleIntervalSeconds: Number(e.target.value),
                  })
                }
              >
                {intervalOptions(
                  configuration?.sqlSampleIntervalOptions,
                  draftCollection.sqlSampleIntervalSeconds,
                ).map((seconds) => (
                  <option key={seconds} value={seconds}>
                    {intervalName(seconds)}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="v6-setting">
            <div>
              <strong>连接使用率告警阈值</strong>
              <small>按各实例 max_connections 换算，一套配置同一比例</small>
            </div>
            <div>
              <input
                className="v6-day-input"
                type="number"
                min={1}
                max={100}
                disabled={busy}
                aria-label="连接使用率告警阈值"
                value={draftCollection.connectionThresholdPercent}
                onChange={(e) =>
                  patchCollection({
                    connectionThresholdPercent: Number(e.target.value),
                  })
                }
              />
              <span>%</span>
            </div>
          </div>

          <div className="v6-setting">
            <div>
              <strong>日常清理执行时间</strong>
              <small>必须记录清理计划、执行结果和失败重试</small>
            </div>
            <div>
              <input
                type="time"
                aria-label="日常清理执行时间"
                disabled={busy}
                value={draftCollection.retentionRunAt}
                onChange={(e) =>
                  patchCollection({ retentionRunAt: e.target.value })
                }
              />
            </div>
          </div>

          <div className="v6-setting">
            <div>
              <strong>按周期执行清理</strong>
              <small>清理前检查任务占用、审批和备份策略</small>
            </div>
            <div>
              <label className="v6-switch-label">
                <input
                  type="checkbox"
                  aria-label="按周期执行清理"
                  disabled={busy}
                  checked={draftCollection.retentionCycleEnabled}
                  onChange={(e) =>
                    patchCollection({
                      retentionCycleEnabled: e.target.checked,
                    })
                  }
                />{" "}
                {draftCollection.retentionCycleEnabled ? "已启用" : "已停用"}
              </label>
            </div>
          </div>

          <div className="v6-setting">
            <div>
              <strong>清理失败自动重试</strong>
              <small>失败后按 1/2/4/8/16/30/60 分钟退避重试；关闭后需手动点「立即清理」</small>
            </div>
            <div>
              <label className="v6-switch-label">
                <input
                  type="checkbox"
                  aria-label="清理失败自动重试"
                  disabled={busy}
                  checked={draftCollection.retentionFailureRetry}
                  onChange={(e) =>
                    patchCollection({
                      retentionFailureRetry: e.target.checked,
                    })
                  }
                />{" "}
                {draftCollection.retentionFailureRetry ? "已启用" : "已停用"}
              </label>
            </div>
          </div>

          <div className="cfg-thresholds">
            <div className="cfg-thresholds-head">
              <strong>告警规则阈值</strong>
              <small>
                以下阈值全部在采样时实时读取，改完下一轮采样即生效；连续 2 次越界才开单，回落到阈值的
                90% 以下才算恢复
              </small>
            </div>
            {(
              [
                [
                  "锁等待会话数",
                  "lockWaitsThreshold",
                  "wait_event_type='Lock' 的会话数，单位：个",
                  1,
                  1000,
                  "个",
                ],
                [
                  "空闲事务会话数",
                  "idleTransactionThreshold",
                  "idle in transaction 会话，会持有锁并阻止 VACUUM，单位：个",
                  1,
                  1000,
                  "个",
                ],
                [
                  "长事务持续时间",
                  "longTransactionSeconds",
                  "单个事务最长持续秒数",
                  5,
                  86400,
                  "秒",
                ],
                [
                  "死元组占比",
                  "deadTuplePercent",
                  "单表死元组占比，需表规模 ≥1000 行才参与统计，单位：%",
                  1,
                  100,
                  "%",
                ],
                [
                  "复制回放延迟",
                  "replicationLagSeconds",
                  "任一备库的回放延迟，单位：秒",
                  1,
                  86400,
                  "秒",
                ],
              ] as [string, keyof typeof draftCollection, string, number, number, string][]
            ).map(([label, key, help, min, max, unit]) => (
              <div className="v6-setting" key={String(key)}>
                <div>
                  <strong>{label}</strong>
                  <small>{help}</small>
                </div>
                <div className="cfg-number">
                  <input
                    type="number"
                    aria-label={label}
                    disabled={busy}
                    min={min}
                    max={max}
                    value={draftCollection[key] as number}
                    onChange={(e) =>
                      patchCollection({
                        [key]: Number(e.target.value),
                      } as Partial<Retention>)
                    }
                  />{" "}
                  <span>{unit}</span>
                </div>
              </div>
            ))}
          </div>

          <div className="cfg-foot-note info">
            保留策略真实生效：到达清理时间后平台会自动删除超过保留天数的监控采样、已恢复告警与巡检报告；
            审计、审批、DDL 版本与发布证据永不删除。预览只统计数量，点「立即清理」才会真正删除。
          </div>
        </section>
      </div>

      <section className="panel cfg-inspection">
        <header className="cfg-panel-head">
          <div>
            <h3>巡检计划</h3>
            <p>
              按间隔对「已开启巡检」的实例逐个自动执行，每次只跑一个实例；手动执行已取消。工作台关闭期间不会执行。
            </p>
          </div>
          <span className={draftInspection.scheduleEnabled ? "chip blue" : "chip neutral"}>
            {draftInspection.scheduleEnabled ? "自动执行" : "已停用"}
          </span>
        </header>

        <div className="v6-setting">
          <div>
            <strong>定时巡检</strong>
            <small>关闭后不再产生新报告；已有报告仍可查看和导出</small>
          </div>
          <div>
            <label className="v6-switch-label">
              <input
                type="checkbox"
                aria-label="定时巡检"
                disabled={busy}
                checked={draftInspection.scheduleEnabled}
                onChange={(e) =>
                  setInspection({
                    ...draftInspection,
                    scheduleEnabled: e.target.checked,
                  })
                }
              />{" "}
              {draftInspection.scheduleEnabled ? "已启用" : "已停用"}
            </label>
          </div>
        </div>

        <div className="v6-setting">
          <div>
            <strong>巡检间隔</strong>
            <small>到期实例按最久未巡检优先排序，同一间隔内不会重复执行</small>
          </div>
          <div>
            <select
              aria-label="巡检间隔"
              disabled={busy || !draftInspection.scheduleEnabled}
              value={draftInspection.intervalMinutes}
              onChange={(e) =>
                setInspection({
                  ...draftInspection,
                  intervalMinutes: Number(e.target.value),
                })
              }
            >
              {intervalOptions(
                configuration?.inspectionIntervalOptions,
                draftInspection.intervalMinutes,
              ).map((minutes) => (
                <option key={minutes} value={minutes}>
                  {intervalLabel(minutes)}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="cfg-foot-note">
          未开启巡检或类型不支持的实例不生成报告；执行失败会记录原因。
        </div>
      </section>

      {dryRun && (
        <section className="panel cfg-preview">
          <header className="cfg-panel-head">
            <div>
              <h3>清理范围预览</h3>
              <p>
                以下为下一轮清理将删除的记录数。保留策略真实生效，审计与发布证据不在删除范围内。
              </p>
            </div>
            <span className="chip warn">预览不删除</span>
          </header>
          <div className="cfg-preview-grid">
            {(
              [
                ["原始采样点", dryRun.monitorSamples],
                ["聚合趋势", dryRun.monitorRollups],
                ["SQL 统计快照", dryRun.sqlSnapshots],
                ["告警事件", dryRun.alertEvents],
                ["待确认告警残留", dryRun.stalePendingAlerts],
                ["巡检报告", dryRun.inspectionReports],
                ["改写导出记录", dryRun.exportArtifacts],
                ["同步指标采样", dryRun.syncSamples],
                ["同步尝试记录", dryRun.syncAttempts],
                ["纳管实例", dryRun.governedInstances],
              ] as [string, number | undefined][]
            )
              // Older backends omit the newer classes; rendering "undefined" would read as zero.
              .filter(([, value]) => typeof value === "number")
              .map(([label, value]) => (
              <div className="cfg-preview-cell" key={label}>
                <span>{label}</span>
                <strong>{String(value)}</strong>
              </div>
            ))}
          </div>
          <dl className="cfg-preview-meta">
            <div>
              <dt>原始截止时间</dt>
              <dd>{dryRun.monitorCutoff}</dd>
            </div>
            <div>
              <dt>聚合截止时间</dt>
              <dd>{dryRun.rollupCutoff}</dd>
            </div>
            <div>
              <dt>下次清理</dt>
              <dd>{dryRun.nextRunAt}</dd>
            </div>
            <div>
              <dt>受保护记录</dt>
              <dd>{dryRun.protectedClasses.join("、")}</dd>
            </div>
            {dryRun.cleanup && (
              <div>
                <dt>清理健康</dt>
                <dd>
                  {dryRun.cleanup.state === "HEALTHY"
                    ? `正常${dryRun.cleanup.lastSuccessfulDay ? `（最近成功 ${dryRun.cleanup.lastSuccessfulDay}）` : "（尚未执行）"}`
                    : dryRun.cleanup.state === "DISABLED"
                      ? "周期清理已停用"
                      : `连续失败 ${dryRun.cleanup.consecutiveFailures} 次：${dryRun.cleanup.lastFailure ?? "未记录原因"}${dryRun.cleanup.nextRetryAt ? `；下次重试 ${dryRun.cleanup.nextRetryAt}` : ""}`}
                </dd>
              </div>
            )}
          </dl>
        </section>
      )}

      <Result value={result} />
    </article>
  );
}