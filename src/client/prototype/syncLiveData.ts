/**
 * 同步页真实数据渲染：把后端同步任务渲染进原型视图。
 *
 * 原型的 run/new/cdc 三个视图里，任务列表、运行详情、指标卡、事件流原本都是
 * 硬编码的演示数据（`public.orders`、`4,820 行/秒`、`task-3748…5b`）。这个模块
 * 负责用 `GET /sync/tasks` 与 `GET /sync/tasks/{id}` 的真实结果重写这些区域。
 *
 * 三条原则：
 * 1. **不伪造**：后端没有的值显示 "—" 或"未采集"，绝不填演示数字。
 * 2. **失败要说出来**：接口失败时在视图顶部渲染错误条，而不是静默保留旧内容
 *    （旧实现只 console.warn，页面看起来一切正常，这是最容易误判的地方）。
 * 3. **空态明确**：没有任务时显示"尚无同步任务"并给出下一步，而不是留一屏假行。
 */

import type { SyncTask, SyncTableResult, SyncVerification } from "../api.ts";

/** 任务状态到界面文案与 chip 样式。未知状态按"未知"处理，不猜成正常。 */
const STATUS_CHIP: Record<string, { label: string; cls: string }> = {
  SUCCEEDED: { label: "成功", cls: "ok" },
  RUNNING: { label: "运行中", cls: "brand" },
  QUEUED: { label: "排队", cls: "brand" },
  READY: { label: "待启动", cls: "warn" },
  WAIT_APPROVAL: { label: "待确认", cls: "warn" },
  PAUSED: { label: "已暂停", cls: "warn" },
  FAILED: { label: "失败", cls: "danger" },
  CANCELLED: { label: "已取消", cls: "ghost" },
  RECONCILING: { label: "待核对", cls: "danger" },
};

/** 模式码到界面文案。计划里存的是 FULL/CONDITION_INCREMENTAL/CDC 这类码。 */
const MODE_LABEL: Record<string, string> = {
  FULL: "异步全量",
  CONDITION_INCREMENTAL: "增量同步",
  CDC: "实时 CDC",
};

/** 逐表状态到 chip。 */
const TABLE_STATUS: Record<string, { label: string; cls: string }> = {
  SUCCEEDED: { label: "成功", cls: "ok" },
  RUNNING: { label: "进行中", cls: "brand" },
  FAILED: { label: "失败", cls: "danger" },
  PENDING: { label: "排队", cls: "ghost" },
};

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** 千分位。null/undefined 明确返回 "—"，避免显示成 0 被误读为"已搬 0 行"。 */
function num(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  return value.toLocaleString("zh-CN");
}

/** ISO 时间到本地 HH:MM:SS。解析失败原样返回，不假装成某个时间。 */
function clock(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString("zh-CN", { hour12: false });
}

/** 任务短码：原型用 `task-3748…5b` 这种形式，这里按真实 taskId 截取同样的观感。 */
function shortId(taskId: string): string {
  const bare = taskId.replace(/^task-/, "");
  if (bare.length <= 12) return taskId;
  return `task-${bare.slice(0, 4)}…${bare.slice(-2)}`;
}

/**
 * 从任务详情里恢复模式：detail 不直接带 mode，但 plan 有。
 * 拿不到时返回空串，界面显示 "—" 而不是猜一个模式。
 */
export function modeOf(task: SyncTask, planMode?: string): string {
  if (planMode) return planMode;
  return "";
}

/** 任务行的进度：按已完成的表数算，与原型 `2 / 2 表 · 184,210 行` 的口径一致。 */
function progressOf(task: SyncTask): { done: number; total: number; rows: number } {
  const tables = task.tableResults ?? [];
  const total = tables.length;
  const done = tables.filter((t) => t.status === "SUCCEEDED" || t.status === "FAILED").length;
  const rows = tables.reduce((sum, t) => sum + (t.commit_ack_rows ?? 0), 0);
  return { done, total, rows };
}

/** 视图级提示条：失败时说明原因，成功时不渲染。 */
function noticeBar(kind: "error" | "info", text: string): string {
  const color = kind === "error" ? "var(--danger)" : "var(--ink-2)";
  const bg = kind === "error" ? "rgba(217,64,64,.06)" : "var(--surface-2, #f6f7fb)";
  const border = kind === "error" ? "var(--danger)" : "var(--line)";
  return (
    `<div class="notice" style="margin:0 0 12px;border-color:${border};background:${bg};color:${color};` +
    `font-size:12px;line-height:1.6;padding:9px 11px;border-radius:8px;border-width:1px;border-style:solid">` +
    `${escapeHtml(text)}</div>`
  );
}

/** 空态：明确告诉人"现在没有任务"，并指出创建路径。 */
function emptyTasks(): string {
  return (
    `<div class="empty" style="padding:22px;text-align:center">` +
    `<div style="font-size:13px;color:var(--ink-2)">尚无同步任务</div>` +
    `<div style="font-size:12px;color:var(--ink-4);margin-top:6px">` +
    `在「新建任务」中选择源与目标端点、确认对象对齐后创建；任务创建后才会出现在这里。</div>` +
    `</div>`
  );
}

/**
 * 首屏加载态：原型自带的演示任务行必须在接口返回前清掉，
 * 否则用户会先看到 `task-3748…5b / 184,210 行` 这批假数据。
 */
export function renderRunLoading(root: HTMLElement): void {
  const metrics = root.querySelector<HTMLElement>(".metrics");
  metrics?.querySelectorAll<HTMLElement>(".metric").forEach((card) => {
    const value = card.querySelector(".v");
    const sub = card.querySelector(".msub");
    if (value) value.textContent = "—";
    if (sub) sub.textContent = "正在读取";
  });
  const container = root.querySelector<HTMLElement>(".card > div:last-child");
  if (!container) return;
  const head = container.querySelector(".trow.head");
  const headHtml = head ? head.outerHTML : "";
  container.innerHTML =
    headHtml +
    `<div class="empty" style="padding:22px;text-align:center">` +
    `<div style="font-size:12px;color:var(--ink-4)">正在读取同步任务…</div></div>`;
}

/**
 * 渲染任务列表。
 *
 * `root` 是 `#view-run`；只替换任务行容器，不动指标卡与卡片标题。
 */
export function renderTaskRows(root: HTMLElement, tasks: SyncTask[], planModes: Map<string, string>): void {
  const container = root.querySelector<HTMLElement>(".card > div:last-child");
  if (!container) return;
  const head = container.querySelector(".trow.head");
  const headHtml = head ? head.outerHTML : "";

  if (tasks.length === 0) {
    container.innerHTML = headHtml + emptyTasks();
    return;
  }

  const rows = tasks
    .map((task) => {
      const chip = STATUS_CHIP[task.status] ?? { label: task.status || "未知", cls: "ghost" };
      const mode = planModes.get(task.taskId) ?? "";
      const modeLabel = MODE_LABEL[mode] ?? (mode || "—");
      const progress = progressOf(task);
      const percent = progress.total === 0 ? 0 : Math.round((progress.done / progress.total) * 100);
      const rowId = escapeHtml(task.taskId);
      const view = mode === "CDC" ? "cdc" : "full";
      return (
        `<div class="trow" data-task-id="${rowId}">` +
        `<span class="mono" title="${rowId}">${shortId(task.taskId)}</span>` +
        `<span>${escapeHtml(modeLabel)}</span>` +
        `<span style="white-space:nowrap">${progress.total || "—"}</span>` +
        `<span><span class="chip ${chip.cls}">${escapeHtml(chip.label)}</span></span>` +
        `<div><div class="pbar"><i style="width:${percent}%"></i></div>` +
        `<div class="pmeta">${progress.done} / ${progress.total || "—"} 表 · ${num(progress.rows)} 行` +
        `</div></div>` +
        `<div class="ops">` +
        `<button class="btn sm" onclick="openRunDetail('${rowId}','${view}')">详情</button>` +
        `<button class="btn sm" onclick="taskMenu(event,'${rowId}','${view}')">管理</button>` +
        `</div></div>`
      );
    })
    .join("");

  container.innerHTML = headHtml + rows;
}

/**
 * 渲染 run 视图顶部的四张指标卡。
 *
 * 只统计真实任务：运行中/待启动/失败/租约占用（无该数据时显示 —）。
 */
export function renderRunMetrics(root: HTMLElement, tasks: SyncTask[]): void {
  const metrics = root.querySelector<HTMLElement>(".metrics");
  if (!metrics) return;
  const running = tasks.filter((t) => t.status === "RUNNING" || t.status === "QUEUED").length;
  const pending = tasks.filter((t) => t.status === "READY" || t.status === "WAIT_APPROVAL").length;
  const failed = tasks.filter((t) => t.status === "FAILED" || t.status === "RECONCILING").length;
  const tablesInFlight = tasks
    .filter((t) => t.status === "RUNNING")
    .reduce((sum, t) => sum + (t.tableResults?.length ?? 0), 0);

  const cards = metrics.querySelectorAll<HTMLElement>(".metric");
  if (cards.length < 4) return;
  const set = (index: number, value: string, hint: string) => {
    const card = cards[index];
    const v = card.querySelector(".v");
    const sub = card.querySelector(".msub");
    if (v) v.textContent = value;
    if (sub) sub.textContent = hint;
  };
  set(0, String(running), running > 0 ? "含排队中的任务" : "当前无运行中任务");
  set(1, String(pending), pending > 0 ? "等待确认或启动" : "无待启动任务");
  set(2, String(failed), failed > 0 ? "可在详情中查看失败原因" : "无失败任务");
  set(3, tablesInFlight > 0 ? `${tablesInFlight} 表` : "—", tablesInFlight > 0 ? "运行任务涉及的表数" : "无运行中任务");
}

/** 逐表结果表体。 */
function tableResultRows(tables: SyncTableResult[]): string {
  if (tables.length === 0)
    return (
      `<tr><td colspan="8" style="text-align:center;color:var(--ink-4);padding:14px">` +
      `本次执行没有逐表结果（任务可能尚未开始执行）</td></tr>`
    );
  return tables
    .map((table) => {
      const chip = TABLE_STATUS[table.status] ?? { label: table.status || "未知", cls: "ghost" };
      const total = table.total_rows ?? table.read_rows ?? 0;
      const done = table.commit_ack_rows ?? 0;
      const percent = total > 0 ? Math.round((done / total) * 100) : 0;
      return (
        `<tr><td class="mono">${escapeHtml(table.source_name)}</td>` +
        `<td class="mono">${escapeHtml(table.target_name)}</td>` +
        `<td style="text-align:right">${num(total)}</td>` +
        `<td style="text-align:right">${num(done)}</td>` +
        `<td style="text-align:right;color:var(--ink-3);white-space:nowrap">—</td>` +
        `<td><div class="rpb"><i style="width:${percent}%"></i></div></td>` +
        `<td><span class="chip ${chip.cls}">${escapeHtml(chip.label)}</span></td>` +
        `<td><span class="chip ${table.quality === "MEASURED" ? "ok" : "ghost"}">` +
        `${table.quality === "MEASURED" ? "实测" : escapeHtml(table.quality || "—")}</span></td></tr>`
      );
    })
    .join("");
}

/** 事件流。 */
function eventRows(task: SyncTask): string {
  const events = task.events ?? [];
  if (events.length === 0)
    return `<div style="color:var(--ink-4);font-size:12px;padding:8px 0">暂无事件记录</div>`;
  return events
    .slice(-12)
    .reverse()
    .map(
      (event) =>
        `<div style="display:flex;gap:10px;padding:5px 0;border-bottom:1px solid var(--line);font-size:12px">` +
        `<span class="mono" style="color:var(--ink-4);white-space:nowrap">${clock(event.created_at)}</span>` +
        `<span style="min-width:132px">${escapeHtml(event.event_type)}</span>` +
        `<span style="color:var(--ink-2)">${escapeHtml(event.status)}</span></div>`,
    )
    .join("");
}

/** 核验结果：把后端 verifications 折成"行数/块哈希"两类结论。 */
function verificationBlock(task: SyncTask): string {
  const list = task.verifications ?? [];
  const latest = new Map<string, SyncVerification[]>();
  for (const item of list) {
    const bucket = latest.get(item.metric) ?? [];
    bucket.push(item);
    latest.set(item.metric, bucket);
  }
  if (list.length === 0)
    return (
      `<div style="border:1px solid var(--line);border-radius:var(--r);padding:11px;font-size:12px;color:var(--ink-4)">` +
      `尚未执行核验；在详情中触发"核验"后会写入行数与块哈希结论。</div>`
    );
  const rows = [...latest.entries()]
    .map(([metric, items]) => {
      // 同一指标取最新一条：历史结论会累积，界面要的是当前状态。
      const newest = items.reduce((a, b) => (a.created_at >= b.created_at ? a : b));
      const ok = newest.status === "PASS";
      return (
        `<div style="display:flex;justify-content:space-between;margin-top:5px">` +
        `<span style="color:var(--ink-3)">${escapeHtml(metric)}</span>` +
        `<span style="color:${ok ? "var(--ok)" : "var(--danger)"}">` +
        `${ok ? "通过" : "未通过"} · ${escapeHtml(newest.actual_value)}</span></div>`
      );
    })
    .join("");
  return (
    `<div style="border:1px solid var(--line);border-radius:var(--r);padding:11px;font-size:12px">` +
    rows +
    `</div>`
  );
}

/**
 * 渲染运行详情抽屉。
 *
 * 原型用一整段静态 HTML（RUN_DETAIL_FULL）表示详情，里面全是演示数字。这里
 * 用真实任务重建同样的骨架：三张指标卡 + 逐表结果 + 分片/核验。
 */
export function renderRunDetail(body: HTMLElement, task: SyncTask, mode: string): void {
  const totalRows = (task.tableResults ?? []).reduce((sum, t) => sum + (t.total_rows ?? 0), 0);
  const ackRows = (task.tableResults ?? []).reduce((sum, t) => sum + (t.commit_ack_rows ?? 0), 0);
  const jobs = task.jobs ?? [];
  const finishedJobs = jobs.filter((j) => j.status === "SUCCEEDED").length;
  const elapsed =
    task.createdAt && task.updatedAt
      ? Math.max(0, Math.round((new Date(task.updatedAt).getTime() - new Date(task.createdAt).getTime()) / 1000))
      : null;

  body.innerHTML =
    `<div class="det">` +
    `<div class="det-h"><h3>运行详情 · ${escapeHtml(shortId(task.taskId))}</h3>` +
    `<div style="display:flex;gap:6px">` +
    `<span class="chip ${(STATUS_CHIP[task.status] ?? { cls: "ghost" }).cls}">` +
    `${escapeHtml((STATUS_CHIP[task.status] ?? { label: task.status }).label)}</span>` +
    `</div></div>` +
    `<div class="det-b">` +
    `<div class="grid3" style="margin-bottom:14px">` +
    `<div class="metric"><div class="k">已提交行数</div>` +
    `<div class="v">${num(ackRows)}</div><div class="hint">目标确认 ack</div></div>` +
    `<div class="metric"><div class="k">源表总行数</div>` +
    `<div class="v">${num(totalRows)}</div><div class="hint">执行时读到的行数</div></div>` +
    `<div class="metric"><div class="k">作业</div>` +
    `<div class="v">${finishedJobs} <small>/ ${jobs.length || "—"}</small></div>` +
    `<div class="hint">${elapsed === null ? "用时未记录" : `用时 ${elapsed}s`}</div></div>` +
    `</div>` +
    `<div style="font-size:11.5px;color:var(--ink-2);margin-bottom:6px">逐表结果</div>` +
    `<div class="tblwrap" style="max-height:none;margin-bottom:14px">` +
    `<table class="tbl"><thead><tr>` +
    `<th style="width:112px">源表</th><th style="width:96px">目标表</th>` +
    `<th style="width:68px;text-align:right">总行数</th><th style="width:64px;text-align:right">已迁移</th>` +
    `<th style="width:58px;text-align:right;white-space:nowrap">数据量</th>` +
    `<th style="width:78px">进度</th><th style="width:60px">状态</th><th style="width:52px">质量</th>` +
    `</tr></thead><tbody>${tableResultRows(task.tableResults ?? [])}</tbody></table></div>` +
    `<div class="split2">` +
    `<div><div style="font-size:11.5px;color:var(--ink-2);margin-bottom:6px">事件</div>` +
    `<div class="tblwrap" style="max-height:220px">${eventRows(task)}</div></div>` +
    `<div><div style="font-size:11.5px;color:var(--ink-2);margin-bottom:6px">核验</div>` +
    verificationBlock(task) +
    `</div></div>` +
    `</div></div>`;
}

/**
 * 在 run 视图顶部放错误条；传空串清除。
 * 单独抽出来是为了让"接口失败"在页面上可见 —— 旧实现只 warn 到控制台。
 */
export function setRunNotice(root: HTMLElement, message: string): void {
  const existing = root.querySelector<HTMLElement>("[data-hgdb-notice]");
  if (!message) {
    existing?.remove();
    return;
  }
  if (existing) {
    existing.textContent = message;
    return;
  }
  const metrics = root.querySelector<HTMLElement>(".metrics");
  if (!metrics) return;
  // 标记必须挂到**实际插入的那个节点**上。之前先给外层包裹打标记、却插入它的
  // firstElementChild，导致清除时按标记找不到节点，提示条永远删不掉。
  const wrapper = document.createElement("div");
  wrapper.innerHTML = noticeBar("error", message);
  const inserted = (wrapper.firstElementChild as HTMLElement) ?? wrapper;
  inserted.dataset.hgdbNotice = "1";
  metrics.insertAdjacentElement("beforebegin", inserted);
}
/**
 * 把真实任务折成原型 REPORT 需要的数据形状。
 *
 * 原型的 `renderReport()` 会自己算汇总、画结论条与卡片，所以只要把 `REPORT`
 * 换成真实值，报告视图就自动变成真的。`bytes`/`moved` 后端没有采集，留 0 并
 * 让界面显示"—"（原型用 fmtBytes(0) → "0 B"，会误导成"零字节"，这里改为 null
 * 让报告页显示"未采集"）。
 */
export type ProtoReport = {
  id: string;
  dir: string;
  mode: string;
  started: string;
  finished: string;
  duration: string;
  objects: {
    src: string;
    tgt: string;
    rows: number;
    done: number;
    bytes: number | null;
    moved: number | null;
    state: string;
    quality: string;
    ms: number;
  }[];
};

/** ISO 到 `YYYY-MM-DD HH:MM:SS`，与原型 REPORT 里的时间格式一致。 */
function stamp(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

/** 毫秒到"X 分 Y 秒"。 */
function humanDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  const total = Math.round(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0 ? `${minutes} 分 ${seconds} 秒` : `${seconds} 秒`;
}

export function toProtoReport(
  task: SyncTask,
  mode: string,
  sourceName: string,
  targetName: string,
  sourceType: string,
  targetType: string,
): ProtoReport {
  const startedMs = task.createdAt ? new Date(task.createdAt).getTime() : NaN;
  const finishedMs = task.updatedAt ? new Date(task.updatedAt).getTime() : NaN;
  const elapsed =
    Number.isFinite(startedMs) && Number.isFinite(finishedMs) ? finishedMs - startedMs : NaN;

  const objects = (task.tableResults ?? []).map((table) => {
    const total = table.total_rows ?? table.read_rows ?? 0;
    const done = table.commit_ack_rows ?? 0;
    return {
      src: table.source_name,
      tgt: table.target_name,
      rows: total,
      done,
      // 后端没有采集字节数：null 表示"未采集"，不要填 0 冒充"零字节"
      bytes: null,
      moved: null,
      state: table.status === "SUCCEEDED" ? "ok" : table.status === "FAILED" ? "bad" : "skip",
      quality:
        table.quality === "MEASURED"
          ? done === total
            ? "实测一致"
            : `实测差 ${total - done} 行`
          : "未采集",
      ms:
        Number.isFinite(elapsed) && task.tableResults?.length
          ? Math.round(elapsed / task.tableResults.length)
          : 0,
    };
  });

  return {
    id: task.taskId,
    dir: `${sourceType} · ${sourceName} → ${targetType} · ${targetName}`,
    mode: MODE_LABEL[mode] ?? (mode || "—"),
    started: stamp(task.createdAt),
    finished: stamp(task.updatedAt),
    duration: humanDuration(elapsed),
    objects,
  };
}

/**
 * 把对象对齐的失败原因写进「范围对象对齐」表格的空态行。
 *
 * 旧实现是在 #view-new 顶部插一条整宽横幅。横幅与第①步的端点卡片是两条互不相干
 * 的信息条，叠在一起把真正的操作区挤到下面，视觉噪音大于信息量，因此撤掉横幅。
 * 原因不能随之丢掉（"源与目标是同一个数据源"是用户唯一能看懂的空表理由），所以
 * 改为落在它本来就属于的地方：对齐结果为空时的那一行。
 */
export function setResolveNotice(root: HTMLElement, message: string): void {
  const body = root.querySelector<HTMLElement>("#rs-body");
  if (!body) return;
  const existing = body.querySelector<HTMLElement>("[data-hgdb-resolve-notice]");
  if (!message) {
    existing?.remove();
    return;
  }
  if (existing) {
    existing.textContent = message;
    return;
  }
  const row = document.createElement("tr");
  row.dataset.hgdbResolveNotice = "1";
  const cell = document.createElement("td");
  cell.colSpan = 7;
  cell.style.cssText =
    "padding:18px;text-align:center;color:var(--danger);line-height:1.6";
  cell.textContent = message;
  row.appendChild(cell);
  body.replaceChildren(row);
}
