/**
 * 映射规则视图：把原型里写死的 PostgreSQL→PostgreSQL 示例表换成当前方向的真实默认规则，
 * 并接上后端的项目级覆盖（只改目标类型）。
 *
 * 原型 `#view-rules` 的 25 行规则来自 HTML 常量，切换目标库只改规则总数：界面会显示
 * `int2 → smallint`，而后端对该方向实际给的是按目标库分派的结果。这里按
 * `sourceDb × targetDb` 调 `/sync/mapping-defaults` 重绘，并补上筛选、搜索与行内详情。
 *
 * 编辑边界：
 * - 支持：为某条默认规则在当前方向覆盖目标类型，保存生成新的规则集版本（带原因，可恢复默认）。
 * - 不支持：新增 / 删除默认规则。默认规则是编译期固定的 ruleId 表，执行计划的列映射按
 *   ruleId 查找；新增一条规则需要同时扩展 rule-set 结构、列映射编译器和预检，仅在前端
 *   “多一行”会造成界面上有、执行时不生效的假象，因此这里明确不提供。
 */

import { ApiError, request } from "./api.ts";

type PolicyKey = "AUTO" | "MANUAL" | "PENDING";

type MappingRule = {
  ruleId: string;
  sourceDb?: string;
  sourceTypes?: string[];
  targetType?: string | null;
  policy?: string;
  conditions?: string[];
  sources?: string[];
  candidates?: { type: string; note?: string; recommended?: boolean }[];
};

type Override = {
  sourceDb: string;
  targetDb: string;
  ruleId: string;
  targetType: string;
  reason: string;
};

type RuleSet = {
  revision: number;
  overrides: Override[];
};

type PolicyMeta = { key: PolicyKey; label: string; chip: string; hint: string };

type ViewState = {
  /** 当前渲染的方向；切回已缓存的方向时也要换回对应规则。 */
  key: string;
  dir: { sourceDb: string; targetDb: string };
  items: MappingRule[] | null;
  loading: boolean;
  error: string;
  filter: "ALL" | PolicyKey;
  query: string;
  /** 展开详情的规则 id；筛选重绘后仍保留。 */
  expanded: Set<string>;
  /** 正在编辑覆盖的规则 id。 */
  editing: string | null;
  /** 请求序号：快速切方向时丢弃先发后至的旧响应。 */
  seq: number;
  /** 规则集版本与覆盖；未加载成功时禁止编辑。 */
  ruleSet: RuleSet | null;
  ruleSetLoading: boolean;
  ruleSetError: string;
  notice: string;
};

const GENERIC_CONDITIONS = new Set([
  "目标版本与字符编码已探测",
  "保留 NULL 语义",
  "目标精度与 scale 可表示源定义",
  "目标长度不短于源定义",
]);

const RULE_SET_ID = "workspace-default";

const states = new WeakMap<HTMLElement, ViewState>();
const cache = new Map<string, MappingRule[]>();

function policyMeta(rule: MappingRule): PolicyMeta {
  switch (rule.policy) {
    case "CONDITIONAL":
      return {
        key: "AUTO",
        label: "自动",
        chip: "ok",
        hint: "前置条件满足时自动映射",
      };
    case "PENDING_ENCODER":
      return {
        key: "PENDING",
        label: "待编码器",
        chip: "warn",
        hint: "模板已定，编码器尚未实现",
      };
    case "MANUAL":
    default:
      return {
        key: "MANUAL",
        label: "人工",
        chip: "warn",
        hint: "须人工确认目标类型",
      };
  }
}

/** 约束一列只放一行：优先展示本规则特有的条件，通用前置条件不重复刷屏。 */
function summaryOf(rule: MappingRule): string {
  const conditions = rule.conditions ?? [];
  const specific = [...conditions].reverse().find((c) => !GENERIC_CONDITIONS.has(c));
  if (specific) return specific;
  return policyMeta(rule).hint;
}

function esc(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function safeUrl(value: string | undefined): string {
  const raw = (value ?? "").trim();
  return /^https?:\/\//i.test(raw) ? esc(raw) : "";
}

function directionOf(view: HTMLElement): { sourceDb: string; targetDb: string } {
  const sourceDb =
    view.querySelector<HTMLSelectElement>("#tpl-src")?.value ?? "POSTGRESQL";
  const targetDb =
    view.querySelector<HTMLSelectElement>("#tpl-tgt")?.value ?? "POSTGRESQL";
  return { sourceDb, targetDb };
}

function filtered(state: ViewState): MappingRule[] {
  const query = state.query.trim().toLowerCase();
  return (state.items ?? []).filter((rule) => {
    if (state.filter !== "ALL" && policyMeta(rule).key !== state.filter) return false;
    if (!query) return true;
    const haystack = [
      ...(rule.sourceTypes ?? []),
      effectiveTarget(rule, state) ?? "",
      ...(rule.conditions ?? []),
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(query);
  });
}

function countsOf(items: MappingRule[]): Record<"ALL" | PolicyKey, number> {
  const counts = { ALL: items.length, AUTO: 0, MANUAL: 0, PENDING: 0 };
  for (const rule of items) counts[policyMeta(rule).key] += 1;
  return counts;
}

function overrideOf(state: ViewState, ruleId: string): Override | undefined {
  return state.ruleSet?.overrides.find(
    (entry) =>
      entry.sourceDb === state.dir.sourceDb &&
      entry.targetDb === state.dir.targetDb &&
      entry.ruleId === ruleId,
  );
}

function effectiveTarget(rule: MappingRule, state: ViewState): string | null {
  return overrideOf(state, rule.ruleId)?.targetType ?? rule.targetType ?? null;
}

function rowHtml(rule: MappingRule, state: ViewState): string {
  const policy = policyMeta(rule);
  const source = (rule.sourceTypes ?? []).join(" / ") || "—";
  const override = overrideOf(state, rule.ruleId);
  const target = effectiveTarget(rule, state) ?? "—";
  const note = summaryOf(rule);
  const allConditions = (rule.conditions ?? []).join("；");
  const expanded = state.expanded.has(rule.ruleId) || state.editing === rule.ruleId;
  const overrideBadge = override
    ? `<span class="mr-ov-badge" title="已覆盖：${esc(override.reason)}">覆盖</span>`
    : "";
  return (
    `<tr class="mr-row ${policy.key.toLowerCase()}${expanded ? " open" : ""}" data-rule="${esc(rule.ruleId)}">` +
    `<td class="mono mr-src-type" title="${esc(source)}">${esc(source)}</td>` +
    `<td class="mono${target === "—" ? " mr-none" : ""}" ` +
    `title="${esc(`默认 ${rule.targetType ?? "—"}${override ? ` · 覆盖为 ${override.targetType}` : ""}`)}">` +
    `${esc(target)}${overrideBadge}</td>` +
    `<td class="mr-note" title="${esc(allConditions || note)}">${esc(note)}</td>` +
    `<td><span class="chip ${policy.chip}" title="${esc(policy.hint)}">${esc(policy.label)}</span></td>` +
    `<td class="mr-exp">` +
    `<button type="button" class="mr-icon" data-edit-rule="${esc(rule.ruleId)}" ` +
    `aria-label="覆盖 ${esc(rule.ruleId)} 的目标类型" title="覆盖目标类型">` +
    `<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M11.2 2.3l2.5 2.5-8.1 8.1-3 .5.5-3 8.1-8.1Z" ` +
    `fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg></button>` +
    `<button type="button" class="mr-toggle" aria-expanded="${expanded}" ` +
    `aria-label="${expanded ? "收起" : "展开"}规则 ${esc(rule.ruleId)}" data-rule="${esc(rule.ruleId)}">` +
    `<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="m4 6 4 4 4-4" ` +
    `fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>` +
    `</button></td></tr>`
  );
}

function editorHtml(rule: MappingRule, state: ViewState, override: Override | undefined): string {
  const candidates = rule.candidates ?? [];
  const candidateChips = candidates.length
    ? `<div class="mr-ov-cands">${candidates
        .map(
          (c) =>
            `<button type="button" class="mr-cand${c.recommended ? " rec" : ""}" data-cand="${esc(c.type)}">` +
            `<b>${esc(c.type)}</b>${c.note ? `<span>${esc(c.note)}</span>` : ""}</button>`,
        )
        .join("")}</div>`
    : "";
  return (
    `<div class="mr-ov" data-rule-form="${esc(rule.ruleId)}">` +
    `<div class="mr-d-h">覆盖目标类型 <span class="mr-ov-sub">仅作用于当前方向；保存后生成新的规则集版本</span></div>` +
    candidateChips +
    `<div class="mr-ov-line">` +
    `<input class="mr-ov-type" aria-label="覆盖目标类型" placeholder="例如 decimal(18,4)" ` +
    `value="${esc(override?.targetType ?? "")}">` +
    `<input class="mr-ov-reason" aria-label="修改原因" placeholder="修改原因（必填，写入审计）" ` +
    `value="${esc(override?.reason ?? "")}">` +
    `<button type="button" class="btn sm primary" data-save-rule="1">保存</button>` +
    (override
      ? `<button type="button" class="btn sm" data-revert-rule="1">恢复默认</button>`
      : "") +
    `<button type="button" class="btn sm" data-cancel-rule="1">取消</button>` +
    `</div>` +
    `<div class="mr-ov-err" hidden></div>` +
    `<div class="mr-ov-hint">默认目标类型 <b class="mono">${esc(rule.targetType ?? "—")}</b> · ` +
    `只支持覆盖现有规则；新增或删除规则需要编译器支持，当前未开放。</div>` +
    `</div>`
  );
}

function detailHtml(rule: MappingRule, state: ViewState): string {
  const policy = policyMeta(rule);
  const conditions = rule.conditions ?? [];
  const candidates = rule.candidates ?? [];
  const sourceUrl = safeUrl(rule.sources?.[0]);
  let sourceHost = "";
  if (sourceUrl) {
    try {
      sourceHost = new URL(rule.sources![0]).host;
    } catch {
      sourceHost = "";
    }
  }
  const override = overrideOf(state, rule.ruleId);
  const conditionList = conditions.length
    ? `<ul class="mr-conds">${conditions.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>`
    : `<div class="mr-conds">后端未给出前置条件。</div>`;
  const candidateBlock =
    candidates.length && state.editing !== rule.ruleId
      ? `<div><div class="mr-d-h">建议目标类型（须人工确认）</div>` +
        `<div class="mr-cands">${candidates
          .map(
            (c) =>
              `<span class="mr-cand${c.recommended ? " rec" : ""}"><b>${esc(c.type)}</b>` +
              `${c.note ? `<span>${esc(c.note)}</span>` : ""}</span>`,
          )
          .join("")}</div></div>`
      : "";
  const overrideLine = override
    ? `<div class="mr-ov-line-note">当前覆盖：<b class="mono">${esc(override.targetType)}</b> · ` +
      `原因：${esc(override.reason)}</div>`
    : "";
  const actions =
    state.editing === rule.ruleId
      ? editorHtml(rule, state, override)
      : `<div class="mr-d-actions">` +
        `<button type="button" class="btn sm" data-edit-rule="${esc(rule.ruleId)}">` +
        `${override ? "修改覆盖" : "覆盖目标类型"}</button>` +
        (override
          ? `<button type="button" class="btn sm" data-revert-rule="${esc(rule.ruleId)}">恢复默认</button>`
          : "") +
        `</div>`;
  return (
    `<tr class="mr-detail" data-for="${esc(rule.ruleId)}"><td colspan="5"><div class="mr-detail-in">` +
    `<div class="mr-d-h">规则 <b>${esc(rule.ruleId)}</b> · ${esc(policy.label)} · 前置条件</div>` +
    conditionList +
    candidateBlock +
    overrideLine +
    (sourceUrl
      ? `<div class="mr-src">规则来源：<a href="${sourceUrl}" target="_blank" rel="noreferrer">${esc(sourceHost)}</a></div>`
      : "") +
    actions +
    `</div></td></tr>`
  );
}

function renderBody(view: HTMLElement): void {
  const state = states.get(view);
  const body = view.querySelector<HTMLTableSectionElement>("#rules-body");
  if (!state || !body) return;
  if (state.loading) {
    body.innerHTML = `<tr><td colspan="5"><div class="mr-state">读取映射规则…</div></td></tr>`;
    return;
  }
  if (state.error) {
    body.innerHTML =
      `<tr><td colspan="5"><div class="mr-state">映射规则读取失败：${esc(state.error)}` +
      `<br><button type="button" class="btn sm" data-retry="1">重试</button>` +
      `</div></td></tr>`;
    return;
  }
  const rows = filtered(state);
  if (!rows.length) {
    body.innerHTML =
      `<tr><td colspan="5"><div class="mr-state">` +
      (state.items?.length ? "没有匹配的规则，换个关键字或清空筛选" : "该方向没有默认规则") +
      `</div></td></tr>`;
    return;
  }
  body.innerHTML = rows
    .map((rule) => {
      const id = rule.ruleId;
      const expanded = state.expanded.has(id) || state.editing === id;
      return rowHtml(rule, state) + (expanded ? detailHtml(rule, state) : "");
    })
    .join("");
}

function renderCounts(view: HTMLElement): void {
  const state = states.get(view);
  if (!state) return;
  const counts = countsOf(state.items ?? []);
  view.querySelectorAll<HTMLElement>(".mr-fc").forEach((button) => {
    const key = (button.dataset.f ?? "ALL") as "ALL" | PolicyKey;
    const count = button.querySelector("b");
    if (count) count.textContent = String(counts[key] ?? 0);
    button.classList.toggle("on", state.filter === key);
  });
  const total = view.querySelector<HTMLElement>("#tpl-count");
  const sub = view.querySelector<HTMLElement>("#tpl-count-sub");
  if (state.items && !state.loading && !state.error) {
    if (total) total.textContent = String(state.items.length);
    if (sub) sub.textContent = "条规则";
  }
}

function renderRevision(view: HTMLElement): void {
  const state = states.get(view);
  const label = view.querySelector<HTMLElement>("#mr-rev");
  if (!state || !label) return;
  if (state.ruleSetError) label.textContent = "覆盖规则不可用";
  else if (state.ruleSetLoading || !state.ruleSet) label.textContent = "规则集读取中…";
  else if (state.ruleSet.revision === 0) label.textContent = "未保存覆盖";
  else label.textContent = `覆盖版本 ${state.ruleSet.revision}`;
  label.title = state.ruleSetError
    ? state.ruleSetError
    : "覆盖保存后生成新的规则集版本，不影响运行中的任务";
}

function renderNotice(view: HTMLElement): void {
  const state = states.get(view);
  const bar = view.querySelector<HTMLElement>(".mr-global");
  if (!state || !bar) return;
  bar.hidden = !state.notice;
  bar.textContent = state.notice;
}

function setState(view: HTMLElement, patch: Partial<ViewState>): void {
  const state = states.get(view);
  if (!state) return;
  Object.assign(state, patch);
  renderCounts(view);
  renderRevision(view);
  renderNotice(view);
  renderBody(view);
}

async function load(view: HTMLElement, force: boolean): Promise<void> {
  const state = states.get(view);
  if (!state) return;
  const dir = directionOf(view);
  const key = `${dir.sourceDb}|${dir.targetDb}`;
  state.dir = dir;
  if (!force && state.key === key && state.items) return;
  if (!force && cache.has(key)) {
    setState(view, { key, items: cache.get(key)!, loading: false, error: "" });
    void ensureRuleSet(view, false);
    return;
  }
  state.seq += 1;
  const seq = state.seq;
  setState(view, { loading: true, error: "" });
  try {
    const result = await request<{ items?: MappingRule[] }>(
      `/sync/mapping-defaults?sourceDb=${encodeURIComponent(dir.sourceDb)}` +
        `&targetDb=${encodeURIComponent(dir.targetDb)}&limit=200`,
    );
    if (!Array.isArray(result?.items)) throw new Error("默认映射响应不合法");
    cache.set(key, result.items);
    if (state.seq !== seq) return;
    setState(view, { key, items: result.items, loading: false, error: "" });
  } catch (failure) {
    const message = failure instanceof Error ? failure.message : "请求失败";
    if (state.seq !== seq) return;
    setState(view, { key: "", items: null, loading: false, error: message });
  }
  void ensureRuleSet(view, force);
}

async function ensureRuleSet(view: HTMLElement, force: boolean): Promise<void> {
  const state = states.get(view);
  if (!state) return;
  if (state.ruleSetLoading) return;
  if (state.ruleSet && !force) return;
  state.ruleSetLoading = true;
  renderRevision(view);
  try {
    const versions = await request<{ revision: number }[]>(
      `/sync/mapping-rule-sets/${RULE_SET_ID}/versions`,
    );
    let set: RuleSet = { revision: 0, overrides: [] };
    if (Array.isArray(versions) && versions.length) {
      const latest = versions[0].revision;
      const body = await request<{
        revision?: number;
        rules?: Override[];
      }>(`/sync/mapping-rule-sets/${RULE_SET_ID}/versions/${latest}`);
      set = {
        revision: body.revision ?? latest,
        overrides: body.rules ?? [],
      };
    }
    state.ruleSet = set;
    state.ruleSetError = "";
  } catch (failure) {
    state.ruleSet = null;
    state.ruleSetError = failure instanceof Error ? failure.message : "读取失败";
  }
  state.ruleSetLoading = false;
  setState(view, {});
}

function toggleDetail(view: HTMLElement, ruleId: string): void {
  const state = states.get(view);
  const body = view.querySelector<HTMLTableSectionElement>("#rules-body");
  if (!state || !body) return;
  const row = body.querySelector<HTMLTableRowElement>(`tr.mr-row[data-rule="${CSS.escape(ruleId)}"]`);
  if (!row) return;
  const detail = body.querySelector<HTMLTableRowElement>(
    `tr.mr-detail[data-for="${CSS.escape(ruleId)}"]`,
  );
  if (state.expanded.has(ruleId)) {
    state.expanded.delete(ruleId);
    if (state.editing === ruleId) state.editing = null;
    detail?.remove();
    row.classList.remove("open");
    row.querySelector(".mr-toggle")?.setAttribute("aria-expanded", "false");
    return;
  }
  const rule = (state.items ?? []).find((item) => item.ruleId === ruleId);
  if (!rule) return;
  state.expanded.add(ruleId);
  row.insertAdjacentHTML("afterend", detailHtml(rule, state));
  row.classList.add("open");
  row.querySelector(".mr-toggle")?.setAttribute("aria-expanded", "true");
}

function startEdit(view: HTMLElement, ruleId: string): void {
  const state = states.get(view);
  if (!state) return;
  if (!state.ruleSet) {
    state.notice = state.ruleSetError
      ? `覆盖规则不可用：${state.ruleSetError}`
      : "规则集仍在读取，请稍后再试";
    setState(view, {});
    return;
  }
  state.editing = ruleId;
  state.expanded.add(ruleId);
  setState(view, {});
}

function editorError(view: HTMLElement, ruleId: string, message: string): void {
  const box = view.querySelector<HTMLElement>(
    `tr.mr-detail[data-for="${CSS.escape(ruleId)}"] .mr-ov-err`,
  );
  if (!box) return;
  box.hidden = false;
  box.textContent = message;
}

async function saveOverride(
  view: HTMLElement,
  rule: MappingRule,
  mode: "save" | "revert",
): Promise<void> {
  const state = states.get(view);
  if (!state?.ruleSet) {
    editorError(view, rule.ruleId, "规则集尚未加载完成，请稍后再试");
    return;
  }
  const detail = view.querySelector<HTMLElement>(
    `tr.mr-detail[data-for="${CSS.escape(rule.ruleId)}"]`,
  );
  const typeInput = detail?.querySelector<HTMLInputElement>(".mr-ov-type");
  const reasonInput = detail?.querySelector<HTMLInputElement>(".mr-ov-reason");
  const targetType = mode === "revert" ? "" : (typeInput?.value ?? "").trim();
  let reason = (reasonInput?.value ?? "").trim();
  if (mode === "save" && !targetType) {
    editorError(view, rule.ruleId, "请填写目标类型，或从上方建议中选择一个");
    return;
  }
  if (!reason) reason = mode === "revert" ? "恢复默认映射" : "";
  if (!reason) {
    editorError(view, rule.ruleId, "请填写修改原因，保存会写入审计");
    return;
  }
  const button = detail?.querySelector<HTMLButtonElement>(
    mode === "revert" ? "[data-revert-rule]" : "[data-save-rule]",
  );
  if (button) {
    button.disabled = true;
    button.textContent = "保存中…";
  }
  try {
    const { sourceDb, targetDb } = state.dir;
    const others = state.ruleSet.overrides.filter(
      (entry) =>
        !(
          entry.sourceDb === sourceDb &&
          entry.targetDb === targetDb &&
          entry.ruleId === rule.ruleId
        ),
    );
    const rules =
      mode === "revert"
        ? others
        : [...others, { sourceDb, targetDb, ruleId: rule.ruleId, targetType, reason }];
    const version = await request<{
      revision: number;
      rules?: Override[];
    }>(
      `/sync/mapping-rule-sets/${RULE_SET_ID}/versions`,
      "POST",
      {
        expectedRevision: state.ruleSet.revision,
        rules,
      },
      `mapping-${randomKey()}`,
    );
    state.ruleSet = {
      revision: version.revision,
      overrides: version.rules ?? rules,
    };
    state.editing = null;
    state.notice =
      mode === "revert"
        ? `已恢复默认映射 · 规则集版本 ${version.revision}`
        : `已保存覆盖 · 规则集版本 ${version.revision}`;
    setState(view, {});
  } catch (failure) {
    const message = failure instanceof Error ? failure.message : "保存失败";
    if (failure instanceof ApiError && failure.code === "VERSION_CONFLICT") {
      await ensureRuleSet(view, true);
      state.editing = null;
      state.notice = "规则集已被其他人修改，已加载最新版本，请重新编辑";
      setState(view, {});
      return;
    }
    editorError(view, rule.ruleId, message);
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = mode === "revert" ? "恢复默认" : "保存";
    }
  }
}

function randomKey(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }
}

function ensureToolbar(view: HTMLElement): void {
  if (view.querySelector(".mr-toolbar")) return;
  const head = view.querySelector(".card-h");
  if (!head) return;

  // 方向选择：给两个下拉补上小标签，并把规则数/覆盖版本移到右侧信息区。
  const picker = view.querySelector<HTMLElement>(".tpl-pick");
  if (picker) {
    const fields = picker.querySelectorAll<HTMLElement>(".tp-field");
    ["源数据库", "目标数据库"].forEach((label, index) => {
      const field = fields[index];
      if (field && !field.querySelector(".mr-lbl")) {
        const span = document.createElement("span");
        span.className = "mr-lbl";
        span.textContent = label;
        field.prepend(span);
      }
    });
    if (!view.querySelector(".mr-meta")) {
      const meta = document.createElement("div");
      meta.className = "mr-meta";
      meta.innerHTML = `<div class="mr-rev" id="mr-rev">规则集读取中…</div>`;
      const sum = picker.querySelector(".tp-sum");
      if (sum) {
        sum.classList.add("mr-count");
        meta.prepend(sum);
      }
      picker.insertAdjacentElement("afterend", meta);
    }
  }

  const toolbar = document.createElement("div");
  toolbar.className = "mr-toolbar";
  toolbar.innerHTML =
    `<div class="mr-filters" role="group" aria-label="按策略筛选">` +
    (["ALL", "AUTO", "MANUAL", "PENDING"] as const)
      .map(
        (key) =>
          `<button type="button" class="mr-fc${key === "ALL" ? " on" : ""}" data-f="${key}">` +
          `${{ ALL: "全部", AUTO: "自动", MANUAL: "人工", PENDING: "待编码器" }[key]}` +
          ` <b>0</b></button>`,
      )
      .join("") +
    `</div>` +
    `<label class="mr-search"><svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">` +
    `<circle cx="7" cy="7" r="4.3" fill="none" stroke="currentColor" stroke-width="1.4"/>` +
    `<path d="m10.3 10.3 3 3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>` +
    `<input type="search" class="mr-q" placeholder="搜索源类型或目标类型" aria-label="搜索映射规则">` +
    `</label>` +
    `<button type="button" class="mr-refresh" aria-label="刷新映射规则" title="刷新映射规则与覆盖版本">` +
    `<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M13.2 8a5.2 5.2 0 1 1-1.6-3.7M13.6 2.6v2.9h-2.9" ` +
    `fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></button>`;
  head.insertAdjacentElement("afterend", toolbar);

  const notice = document.createElement("div");
  notice.className = "mr-global";
  notice.hidden = true;
  toolbar.insertAdjacentElement("afterend", notice);

  // 表头补一列展开入口。列宽用 colgroup 固定：只给 th 设宽度时，
  // fixed 布局会把剩余宽度再摊给「策略」列，导致约束列被挤成省略号、右侧一大片空。
  const table = view.querySelector<HTMLTableElement>("#rules-tbl");
  if (table) {
    let cols = table.querySelector("colgroup");
    if (!cols) {
      cols = document.createElement("colgroup");
      table.insertBefore(cols, table.firstChild);
    }
    cols.innerHTML =
      `<col style="width:29%"><col style="width:19%"><col>` +
      `<col style="width:112px"><col style="width:64px">`;
    const thead = table.querySelector<HTMLTableSectionElement>("thead");
    if (thead) {
      thead.innerHTML =
        `<tr><th>源类型</th><th>目标类型</th><th>约束与风险</th>` +
        `<th>策略</th><th class="mr-exp"></th></tr>`;
    }
  }
  const wrap = view.querySelector<HTMLElement>(".tblwrap");
  if (wrap) wrap.classList.add("mr-scroll");
}

function bind(view: HTMLElement): void {
  if (view.dataset.mrBound === "1") return;
  view.dataset.mrBound = "1";
  view.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const chip = target.closest<HTMLElement>(".mr-fc");
    if (chip) {
      const key = (chip.dataset.f ?? "ALL") as "ALL" | PolicyKey;
      setState(view, { filter: key });
      return;
    }
    if (target.closest(".mr-refresh") || target.closest("[data-retry]")) {
      void load(view, true);
      return;
    }
    const candidate = target.closest<HTMLElement>("[data-cand]");
    if (candidate) {
      const input = view.querySelector<HTMLInputElement>(".mr-ov-type");
      if (input) {
        input.value = candidate.dataset.cand ?? "";
        input.focus();
      }
      return;
    }
    const edit = target.closest<HTMLElement>("[data-edit-rule]");
    if (edit) {
      event.stopPropagation();
      const id = edit.dataset.editRule ?? "";
      if (id) startEdit(view, id);
      return;
    }
    const save = target.closest<HTMLElement>("[data-save-rule]");
    if (save) {
      const form = save.closest<HTMLElement>("[data-rule-form]");
      const rule = (states.get(view)?.items ?? []).find(
        (item) => item.ruleId === form?.dataset.ruleForm,
      );
      if (rule) void saveOverride(view, rule, "save");
      return;
    }
    const revert = target.closest<HTMLElement>("[data-revert-rule]");
    if (revert) {
      const id = revert.dataset.revertRule ?? "";
      const form = revert.closest<HTMLElement>("[data-rule-form]");
      const ruleId = id || form?.dataset.ruleForm || "";
      const rule = (states.get(view)?.items ?? []).find((item) => item.ruleId === ruleId);
      if (rule) void saveOverride(view, rule, "revert");
      return;
    }
    if (target.closest("[data-cancel-rule]")) {
      setState(view, { editing: null });
      return;
    }
    const toggle = target.closest<HTMLElement>(".mr-toggle");
    if (toggle) {
      event.stopPropagation();
      const id = toggle.dataset.rule ?? "";
      if (id) toggleDetail(view, id);
      return;
    }
    const row = target.closest<HTMLTableRowElement>("tr.mr-row");
    if (row?.dataset.rule) toggleDetail(view, row.dataset.rule);
  });
  view.addEventListener("input", (event) => {
    const input = event.target as HTMLInputElement;
    if (!input.classList.contains("mr-q")) return;
    setState(view, { query: input.value });
  });
  view.querySelector("#tpl-src")?.addEventListener("change", () => {
    setState(view, { editing: null, notice: "" });
    void load(view, false);
  });
  view.querySelector("#tpl-tgt")?.addEventListener("change", () => {
    setState(view, { editing: null, notice: "" });
    void load(view, false);
  });
}

/**
 * 安装规则视图。可在每次原型重绘后调用：工具栏/表头按 DOM 是否存在判断，
 * 事件绑定在视图上只做一次。
 */
export function installMappingRulesView(host: ParentNode): void {
  const view = host.querySelector<HTMLElement>("#view-rules");
  if (!view) return;
  // 原型用内联 onclick 切页签：事件冒泡到 host 时 showView 已经执行完毕。
  if (host instanceof HTMLElement && host.dataset.mrTabBound !== "1") {
    host.dataset.mrTabBound = "1";
    host.addEventListener("click", (event) => {
      const tab = (event.target as HTMLElement).closest?.(".views button");
      if (tab?.textContent?.includes("映射规则")) refreshMappingRulesIfVisible(host);
    });
  }
  if (!states.has(view)) {
    states.set(view, {
      key: "",
      dir: directionOf(view),
      items: null,
      loading: true,
      error: "",
      filter: "ALL",
      query: "",
      expanded: new Set(),
      editing: null,
      seq: 0,
      ruleSet: null,
      ruleSetLoading: false,
      ruleSetError: "",
      notice: "",
    });
  }
  ensureToolbar(view);
  bind(view);
  // 演示用的本地编辑入口不落库，直接移除；真正的覆盖编辑在行内完成。
  view.querySelector("#btn-edit")?.remove();
  view.querySelector("#btn-save")?.remove();
  const hint = view.querySelector("#rules-hint");
  if (hint) {
    hint.textContent =
      "默认规则只读 · 行内「覆盖目标类型」生成新的规则集版本 · 新增/删除规则暂不支持";
  }
  // 只有视图可见时才取数：隐藏时发请求既浪费又会在测试里制造额外调用。
  if (view.classList.contains("on")) void load(view, false);
}

/** 页签切到「映射规则」后调用；原型的内联 showView 先执行，这里只补数据。 */
export function refreshMappingRulesIfVisible(host: ParentNode): void {
  const view = host.querySelector<HTMLElement>("#view-rules");
  if (!view || !view.classList.contains("on")) return;
  ensureToolbar(view);
  bind(view);
  void load(view, false);
}