// 瀚高同步技术专家 · 工作台版界面
// 业务逻辑（项目校验、场景需求分析、知识库检索、报告 Markdown 生成）全部来自
// vendor/hgdb_datasync，原样复用；本文件只负责界面与交互流程。
import React, { useMemo, useRef, useState } from "react";
import { ICONS } from "./icons.ts";

export type SyncExpertLogic = {
  REQUIREMENT_SCENARIOS: Scenario[];
  normalizeProject: (form: Form) => any;
  buildScenarioAnalysis: (o: { scenarioIds: string[]; description: string }) => any;
  buildScenarioMarkdown: (report: any, at: string, project: any) => string;
  searchKnowledgeForProject: (project: any) => any;
  buildKnowledgeSolutionMarkdown: (result: any) => string;
  buildKnowledgeAppendixMarkdown: (kind: "risk" | "mapping", result: any) => string;
  PROVIDED_LOGOS: Record<string, string>;
};
type Scenario = { id: string; code: string; title: string; goal: string; focus: string };
type Form = {
  project_id: string; name: string; scenario: string; requirement_scenario: string;
  source_db: string; source_version: string; target_db: string; target_version: string;
};
type Page = "overview" | "project" | "requirements" | "plan";

const SOURCES: { db: string; logo: string }[] = [
  { db: "Oracle", logo: "oracle" },
  { db: "MySQL", logo: "mysql" },
  { db: "SQL Server", logo: "sqlserver" },
  { db: "PostgreSQL", logo: "postgresql" },
];
const LEGACY_SCENARIO: Record<string, string> = {
  migration: "一次性迁移", continuous: "数据解耦", domestic: "国产割接", "read-split": "数据解耦",
  aggregation: "数据汇总", distribution: "数据解耦", bidirectional: "数据解耦", disaster: "逻辑灾备",
};
const INITIAL_FORM: Form = {
  project_id: "PROJECT-001", name: "逻辑同步评估", scenario: "国产割接", requirement_scenario: "",
  source_db: "Oracle", source_version: "19c", target_db: "瀚高", target_version: "V9",
};

const fmtTime = (iso: string) => {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? iso : d.toLocaleString("zh-CN", { hour12: false });
};
const Icon = ({ name, size = "md" }: { name: keyof typeof ICONS; size?: "sm" | "md" | "lg" }) => (
  <span className={`dsx-icon dsx-icon-${size}`} aria-hidden="true"><img src={ICONS[name]} alt="" /></span>
);
const Chip = ({ tone = "neutral", children }: { tone?: "neutral" | "ok" | "warn" | "bad" | "brand"; children: React.ReactNode }) => (
  <span className={`dsx-chip dsx-chip-${tone}`}>{children}</span>
);

/* ---------- 轻量 Markdown 渲染（知识库文档用：标题/段落/列表/表格/引用/代码） ---------- */
function inline(text: string, key = 0): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const re = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g;
  let last = 0, m: RegExpExecArray | null, i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const t = m[0];
    if (t[0] === "`") out.push(<code key={`${key}-${i++}`}>{t.slice(1, -1)}</code>);
    else if (t[0] === "*") out.push(<strong key={`${key}-${i++}`}>{inline(t.slice(2, -2), key + 1)}</strong>);
    else out.push(t.replace(/^\[([^\]]+)\].*$/, "$1"));
    last = m.index + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
const cells = (row: string) => row.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
export type Heading = { id: string; text: string };
function renderMarkdown(src: string, idPrefix: string): { nodes: React.ReactNode[]; toc: Heading[] } {
  const lines = String(src || "").replace(/\r/g, "").split("\n");
  const nodes: React.ReactNode[] = [];
  const toc: Heading[] = [];
  let i = 0, k = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    if (line.startsWith("```")) {
      const buf: string[] = []; i++;
      while (i < lines.length && !lines[i].startsWith("```")) buf.push(lines[i++]);
      i++; nodes.push(<pre key={k++} className="dsx-md-pre">{buf.join("\n")}</pre>); continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const level = Math.min(h[1].length, 4);
      if (level === 1) { i++; continue; } // 文档标题已在卡片头部展示
      const id = `${idPrefix}-h${k}`;
      if (level === 2) toc.push({ id, text: h[2].replace(/[`*]/g, "") });
      nodes.push(React.createElement(`h${level + 1}`, { key: k++, id, className: `dsx-md-h${level}` }, inline(h[2])));
      i++; continue;
    }
    if (/^-{3,}\s*$/.test(line)) { i++; continue; }
    if (line.trim().startsWith("|") && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      const head = cells(line); i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) rows.push(cells(lines[i++]));
      nodes.push(
        <div key={k++} className="dsx-md-table"><table>
          <thead><tr>{head.map((c, j) => <th key={j}>{inline(c)}</th>)}</tr></thead>
          <tbody>{rows.map((r, ri) => <tr key={ri}>{head.map((_, j) => <td key={j}>{inline(r[j] ?? "")}</td>)}</tr>)}</tbody>
        </table></div>);
      continue;
    }
    if (line.startsWith(">")) {
      const buf: string[] = [];
      while (i < lines.length && lines[i].startsWith(">")) buf.push(lines[i++].replace(/^>\s?/, ""));
      nodes.push(<blockquote key={k++} className="dsx-md-quote">{buf.map((b, j) => <p key={j}>{inline(b)}</p>)}</blockquote>);
      continue;
    }
    if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items: string[] = [];
      while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*([-*]|\d+\.)\s+/, ""));
      const L = ordered ? "ol" : "ul";
      nodes.push(<L key={k++} className="dsx-md-list">{items.map((t, j) => <li key={j}>{inline(t)}</li>)}</L>);
      continue;
    }
    const buf: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^(#|>|```|\s*\||\s*([-*]|\d+\.)\s)/.test(lines[i]) && !/^-{3,}\s*$/.test(lines[i])) buf.push(lines[i++]);
    if (!buf.length) { buf.push(lines[i++]); }
    nodes.push(<p key={k++}>{inline(buf.join(" "))}</p>);
  }
  return { nodes, toc };
}

/* ---------------------------------- 主组件 ---------------------------------- */
export function SyncExpertView({ logic, version }: { logic: SyncExpertLogic; version?: string }) {
  const L = logic;
  const [page, setPage] = useState<Page>("overview");
  const [form, setForm] = useState<Form>(INITIAL_FORM);
  const [reqDescription, setReqDescription] = useState("");
  const [reqReport, setReqReport] = useState<any>(null);
  const [syncPlan, setSyncPlan] = useState<any>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [notice, setNotice] = useState("");
  const [demoActive, setDemoActive] = useState(false);
  const [docTab, setDocTab] = useState<"plan" | "mapping" | "risk">("plan");
  const beforeDemo = useRef<any>(null);

  let project: any = null, projectError = "";
  try { project = L.normalizeProject(form); } catch (e: any) { projectError = e.message; }
  const scenarios = L.REQUIREMENT_SCENARIOS;
  const currentScenario = scenarios.find((s) => s.id === form.requirement_scenario);
  const projectReady = !!(form.project_id.trim() && form.name.trim() && form.source_version.trim() && form.target_version.trim() && form.requirement_scenario && !projectError);
  const reqValid = reqReport && reqReport.scenarioId === form.requirement_scenario ? reqReport : null;

  const go = (p: Page) => { setPage(p); setExportOpen(false); };
  const update = (key: keyof Form, value: string) => {
    setDemoActive(false);
    if (reqReport || syncPlan) setNotice("项目资料已修改，请重新生成需求报告和同步方案。");
    setReqReport(null); setSyncPlan(null); setExportOpen(false);
    setForm((old) => ({ ...old, [key]: value, ...(key === "requirement_scenario" ? { scenario: LEGACY_SCENARIO[value] || "国产割接" } : {}) }));
  };
  function download(name: string, value: string) {
    const blob = new Blob([String(value ?? "")], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob), a = document.createElement("a");
    a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function loadDemo() {
    if (!demoActive) beforeDemo.current = { form, reqDescription, page, reqReport, syncPlan };
    const demo: Form = {
      project_id: "DEMO-ORACLE19C-HGDB", name: "Oracle 19c → 瀚高 V9 示例项目", scenario: "国产割接", requirement_scenario: "domestic",
      source_db: "Oracle", source_version: "19c", target_db: "瀚高", target_version: "V9",
    };
    const description = "示例项目：Oracle 19c 源端，数据库国产化替换场景，目标端瀚高 V9。";
    const report = L.buildScenarioAnalysis({ scenarioIds: ["domestic"], description });
    const generatedAt = new Date().toISOString();
    const markdown = L.buildScenarioMarkdown(report, generatedAt, demo);
    const result = L.searchKnowledgeForProject(demo);
    setForm(demo); setReqDescription(description);
    setReqReport({ scenarioId: "domestic", report, markdown, generatedAt, projectSnapshot: demo });
    setSyncPlan({ result, generatedAt, projectSnapshot: demo });
    setExportOpen(false); setDemoActive(true); setDocTab("plan");
    setNotice("已加载示例项目。示例结果仅用于功能演示，不代表现场验证。"); setPage("plan");
  }
  function exitDemo() {
    const old = beforeDemo.current;
    if (old) { setForm(old.form); setReqDescription(old.reqDescription); setPage(old.page); setReqReport(old.reqReport); setSyncPlan(old.syncPlan); }
    beforeDemo.current = null; setDemoActive(false); setExportOpen(false); setNotice("已退出演示并恢复加载前的项目。");
  }
  function generateRequirementReport() {
    if (!form.project_id.trim()) return setNotice("请填写项目编号。");
    if (!form.name.trim()) return setNotice("请填写项目名称。");
    if (!form.source_version.trim() || !form.target_version.trim()) return setNotice("请填写源端和目标端数据库版本。");
    if (!form.requirement_scenario) return setNotice("请选择一种同步场景。");
    try {
      const current = L.normalizeProject(form);
      const report = L.buildScenarioAnalysis({ scenarioIds: [form.requirement_scenario], description: reqDescription });
      if (report.scenario_count !== 1) throw Error("场景报告未能按单一场景生成");
      const generatedAt = new Date().toISOString();
      const markdown = L.buildScenarioMarkdown(report, generatedAt, current);
      setReqReport({ scenarioId: form.requirement_scenario, report, markdown, generatedAt, projectSnapshot: current });
      setSyncPlan(null); setExportOpen(false);
      setNotice("需求分析报告已生成。审阅后点击“规划同步方案”继续。");
      setPage("requirements");
    } catch (e: any) { setNotice("需求报告生成失败：" + e.message); }
  }
  function generateSyncPlan() {
    if (!reqReport) { setNotice("请先生成需求分析报告。"); setPage("project"); return; }
    try {
      const current = L.normalizeProject(form);
      const result = L.searchKnowledgeForProject(current);
      const generatedAt = new Date().toISOString();
      setSyncPlan({ result, generatedAt, projectSnapshot: current });
      setExportOpen(false); setDocTab("plan");
      setNotice(result.readiness_label + "。请结合项目实际情况审阅方案及适用范围。");
      setPage("plan");
    } catch { setNotice("同步方案生成失败，请检查项目资料后重试。"); }
  }
  function exportDoc(kind: "requirements" | "solution" | "risks" | "mapping") {
    if (!reqReport || !syncPlan) return setNotice("需求报告或同步方案已失效，请重新生成。");
    const id = String(form.project_id || "PROJECT").replace(/[^A-Za-z0-9._-]/g, "_");
    const r = syncPlan.result;
    if (kind === "requirements") download("需求分析报告-" + id + ".md", reqReport.markdown);
    else if (kind === "solution") download("同步方案规划报告-" + id + ".md", L.buildKnowledgeSolutionMarkdown(r));
    else if (kind === "risks") download("附录-风险报告-" + id + ".md", L.buildKnowledgeAppendixMarkdown("risk", r));
    else download("附录-数据类型映射建议-" + id + ".md", L.buildKnowledgeAppendixMarkdown("mapping", r));
    setExportOpen(false);
  }

  const logoOf = (db: string) => L.PROVIDED_LOGOS[SOURCES.find((s) => s.db === db)?.logo || ""] || "";
  const Route = ({ p }: { p: any }) => (
    <span className="dsx-route">
      {logoOf(p.source_db) && <img src={logoOf(p.source_db)} alt="" />}{p.source_db} {p.source_version}
      <span className="dsx-route-arrow">→</span>
      <img src={ICONS.hg} alt="" className="dsx-route-hg" />{p.target_db} {p.target_version}
    </span>
  );

  /* 步骤状态 */
  const steps: { id: Page; no: string; label: string; done: boolean; state: string }[] = [
    { id: "project", no: "1", label: "项目信息", done: projectReady, state: projectReady ? "已完成" : "待填写" },
    { id: "requirements", no: "2", label: "需求分析报告", done: !!reqValid, state: reqValid ? "已生成" : "未生成" },
    { id: "plan", no: "3", label: "同步方案", done: !!syncPlan, state: syncPlan ? syncPlan.result.readiness_label : "未生成" },
  ];

  /* ------------------------------ 概览 ------------------------------ */
  const overview = (
    <>
      <section className="dsx-card dsx-banner">
        <div className="dsx-banner-copy">
          <span className="dsx-banner-kicker">瀚高同步技术专家{version ? ` · v${version}` : ""}</span>
          <h1>让同步方案，有据可依</h1>
          <p>选择同步场景、填写源端与目标端版本，即可生成需求分析报告，并从内置知识库匹配同步规划方案、数据类型映射建议和风险评估报告。</p>
          <dl className="dsx-banner-stats">
            <div><dt>{scenarios.length}</dt><dd>种同步场景</dd></div>
            <div><dt>{SOURCES.length}</dt><dd>类源端数据库</dd></div>
            <div><dt>3</dt><dd>份评审文档</dd></div>
          </dl>
          <div className="dsx-banner-actions">
            <button type="button" className="dsx-btn dsx-btn-dark dsx-btn-lg" onClick={() => go("project")}>开始评估</button>
            {demoActive
              ? <button type="button" className="dsx-btn dsx-btn-lg" onClick={exitDemo}>退出示例演示</button>
              : <button type="button" className="dsx-btn dsx-btn-lg" onClick={loadDemo}>查看示例项目</button>}
          </div>
        </div>
        <div className="dsx-banner-visual" aria-label="支持的同步链路：Oracle、MySQL、SQL Server、PostgreSQL 同步至瀚高数据库">
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            {[12.5, 37.5, 62.5, 87.5].map((y) => (
              <g key={y}>
                <path d={`M30 ${y} C 42 ${y}, 42 50, 54 50`} className="dsx-wire" />
                <path d={`M30 ${y} C 42 ${y}, 42 50, 54 50`} className="dsx-wire-flow" />
              </g>
            ))}
            <path d="M66 50 L74 50" className="dsx-wire" />
            <path d="M66 50 L74 50" className="dsx-wire-flow" />
          </svg>
          <ul className="dsx-bv-sources">
            {SOURCES.map((x) => <li key={x.db}><img src={L.PROVIDED_LOGOS[x.logo]} alt="" />{x.db}</li>)}
          </ul>
          <div className="dsx-bv-hub"><img src={ICONS.plan} alt="" /><span>同步专家</span></div>
          <div className="dsx-bv-target"><img src={ICONS.hg} alt="" /><strong>瀚高数据库</strong><span>V9 · V4.5</span></div>
        </div>
      </section>

      <section className="dsx-card">
        <div className="dsx-card-head"><h3>评估流程</h3><span className="dsx-sub">三步完成一次同步方案评估</span></div>
        <div className="dsx-flow">
          {([
            { s: steps[0], icon: "project", desc: "填写项目编号与名称，在 8 种同步场景中选择 1 种，确认源端、目标端数据库及版本。" },
            { s: steps[1], icon: "analysis", desc: "按所选场景生成需求分析基线：业务目标、边界、风险、关键问题、验收关注点与 13 项核心指标。" },
            { s: steps[2], icon: "plan", desc: "从内置知识库匹配同步规划方案、数据类型映射建议和风险评估报告，并给出适用性结论。" },
          ] as const).map(({ s, icon, desc }) => (
            <button type="button" key={s.id} className="dsx-flow-step" onClick={() => go(s.id)}>
              <div className="dsx-flow-top"><Icon name={icon} /><Chip tone={s.done ? "ok" : "neutral"}>{s.state}</Chip></div>
              <strong><span className="dsx-flow-no">0{s.no}</span>{s.label}</strong>
              <p>{desc}</p>
            </button>
          ))}
        </div>
      </section>

      <section className="dsx-card">
        <div className="dsx-card-head"><h3>覆盖的同步场景</h3><span className="dsx-sub">共 {scenarios.length} 种，评估时选择其中 1 种</span></div>
        <ul className="dsx-scene-grid">
          {scenarios.map((x) => (
            <li key={x.id}><span className="dsx-code">{x.code}</span><strong>{x.title}</strong><small>{x.goal}</small></li>
          ))}
        </ul>
      </section>

      <p className="dsx-footnote"><Icon name="shield" size="sm" />分析过程不连接数据库、不执行 SQL 或主机命令；结果为技术评审参考，不代表现场验证或产品认证。</p>
    </>
  );

  /* ------------------------------ 项目信息 ------------------------------ */
  const field = (label: string, key: keyof Form, required = false) => (
    <label className="dsx-field">
      <span>{label}{required && <em>*</em>}</span>
      <input type="text" value={form[key]} maxLength={120} autoComplete="off" onChange={(e) => update(key, e.target.value)} />
    </label>
  );
  const checks = [
    { ok: !!form.project_id.trim(), label: "项目编号" },
    { ok: !!form.name.trim(), label: "项目名称" },
    { ok: !!form.requirement_scenario, label: "同步场景" },
    { ok: !!(form.source_version.trim() && form.target_version.trim()), label: "数据库版本" },
  ];
  const projectPage = (
    <div className="dsx-split">
      <div className="dsx-stack">
        <section className="dsx-card">
          <div className="dsx-card-head"><h3>项目</h3></div>
          <div className="dsx-form-2">{field("项目编号", "project_id", true)}{field("项目名称", "name", true)}</div>
          <label className="dsx-field dsx-mt">
            <span>业务背景说明<small>可选</small></span>
            <textarea rows={3} value={reqDescription} placeholder="补充同步方向、业务目标、数据规模、停机窗口、RPO/RTO 等信息。"
              onChange={(e) => { setReqDescription(e.target.value); setReqReport(null); setSyncPlan(null); setExportOpen(false); }} />
          </label>
        </section>

        <section className="dsx-card">
          <div className="dsx-card-head"><h3>同步场景</h3><span className="dsx-sub">8 选 1</span></div>
          <div className="dsx-scenarios" role="radiogroup" aria-label="同步场景">
            {scenarios.map((s) => {
              const on = form.requirement_scenario === s.id;
              return (
                <label key={s.id} className={"dsx-scenario" + (on ? " is-on" : "")}>
                  <input type="radio" name="dsx-scenario" value={s.id} checked={on} onChange={() => update("requirement_scenario", s.id)} />
                  <span className="dsx-code">{s.code}</span>
                  <strong>{s.title}</strong>
                  <small>{s.goal}</small>
                </label>
              );
            })}
          </div>
          {currentScenario && (
            <div className="dsx-focus"><span>关注点</span><p>{currentScenario.focus}</p></div>
          )}
        </section>

        <section className="dsx-card">
          <div className="dsx-card-head"><h3>数据库</h3><span className="dsx-sub">请按实际环境填写版本，版本适用性将在方案评审时确认</span></div>
          <div className="dsx-db">
            <div className="dsx-db-side">
              <span className="dsx-label">源端数据库</span>
              <div className="dsx-db-pick" role="radiogroup" aria-label="源端数据库类型">
                {SOURCES.map((s) => (
                  <button type="button" role="radio" aria-checked={form.source_db === s.db} key={s.db}
                    className={"dsx-db-opt" + (form.source_db === s.db ? " is-on" : "")} onClick={() => update("source_db", s.db)}>
                    <img src={L.PROVIDED_LOGOS[s.logo]} alt="" />{s.db}
                  </button>
                ))}
              </div>
              {field("源端版本", "source_version", true)}
            </div>
            <div className="dsx-db-arrow" aria-hidden="true">→</div>
            <div className="dsx-db-side">
              <span className="dsx-label">目标数据库</span>
              <div className="dsx-db-pick">
                <span className="dsx-db-opt is-on is-fixed"><img src={ICONS.hg} alt="" />瀚高数据库</span>
              </div>
              {field("目标端版本", "target_version", true)}
            </div>
          </div>
        </section>
      </div>

      <aside className="dsx-aside">
        <section className="dsx-card">
          <div className="dsx-card-head"><h3>评估摘要</h3></div>
          <dl className="dsx-kv">
            <dt>项目</dt><dd>{form.name || "—"}<small>{form.project_id || "未填写编号"}</small></dd>
            <dt>场景</dt><dd>{currentScenario ? `${currentScenario.code} ${currentScenario.title}` : <span className="dsx-sub">尚未选择</span>}</dd>
            <dt>链路</dt><dd><Route p={form} /></dd>
          </dl>
          <ul className="dsx-checks">
            {checks.map((c) => <li key={c.label} className={c.ok ? "is-ok" : ""}><span aria-hidden="true">{c.ok ? "✓" : ""}</span>{c.label}</li>)}
          </ul>
          {projectError && <p className="dsx-error">{projectError}</p>}
          <button type="button" className="dsx-btn dsx-btn-dark dsx-btn-block" disabled={!form.requirement_scenario} onClick={generateRequirementReport}>生成需求分析报告</button>
        </section>
      </aside>
    </div>
  );

  /* ------------------------------ 空状态 ------------------------------ */
  const empty = (icon: keyof typeof ICONS, title: string, desc: string, action: React.ReactNode) => (
    <section className="dsx-card dsx-empty"><Icon name={icon} size="lg" /><strong>{title}</strong><p>{desc}</p>{action}</section>
  );

  /* ------------------------------ 需求分析报告 ------------------------------ */
  let requirementPage: React.ReactNode;
  const scene = reqValid?.report?.scenes?.[0];
  if (!reqValid || !scene) {
    requirementPage = empty("analysis", "尚未生成需求分析报告", "请先在项目信息中选择同步场景并生成需求报告。",
      <button type="button" className="dsx-btn dsx-btn-dark" onClick={() => go("project")}>前往项目信息</button>);
  } else {
    const report = reqValid.report, p = reqValid.projectSnapshot;
    requirementPage = (
      <div className="dsx-stack">
        <section className="dsx-card dsx-hero">
          <div className="dsx-hero-main">
            <div className="dsx-chips"><Chip tone="warn">专家分析建议</Chip><Chip>单一场景</Chip></div>
            <h2>{report.title}</h2>
            <dl className="dsx-meta">
              <div><dt>项目</dt><dd>{p.name}<small>{p.project_id}</small></dd></div>
              <div><dt>场景</dt><dd>{scene.code} {scene.title}</dd></div>
              <div><dt>链路</dt><dd><Route p={p} /></dd></div>
              <div><dt>生成时间</dt><dd>{fmtTime(reqValid.generatedAt)}</dd></div>
            </dl>
            {report.description && <p className="dsx-desc"><span>业务背景</span>{report.description}</p>}
          </div>
          <button type="button" className="dsx-btn dsx-btn-dark" onClick={generateSyncPlan}>规划同步方案</button>
        </section>

        <div className="dsx-grid-4">
          {([
            ["goal", "主要业务目标", scene.goal, ""], ["scope", "场景边界", scene.boundary, ""],
            ["focus", "技术关注点", scene.focus, ""], ["risk", "主要风险", scene.risks, "is-risk"],
          ] as const).map(([icon, title, text, cls]) => (
            <section key={title} className={"dsx-card dsx-fact " + cls}>
              <div className="dsx-fact-head"><Icon name={icon} size="sm" /><h3>{title}</h3></div>
              <p>{text}</p>
            </section>
          ))}
        </div>

        <div className="dsx-grid-2">
          <section className="dsx-card">
            <div className="dsx-card-head"><h3>关键需求分析问题</h3><span className="dsx-sub">{scene.key_questions.length} 项</span></div>
            <ol className="dsx-qlist">{scene.key_questions.map((q: string, i: number) => <li key={i}><span>Q{i + 1}</span><p>{q}</p></li>)}</ol>
          </section>
          <section className="dsx-card">
            <div className="dsx-card-head"><h3>建议验收关注点</h3><span className="dsx-sub">{scene.acceptance_criteria.length} 项</span></div>
            <ul className="dsx-clist">{scene.acceptance_criteria.map((q: string, i: number) => <li key={i}>{q}</li>)}</ul>
          </section>
        </div>

        <section className="dsx-card">
          <div className="dsx-card-head"><h3>13 项核心业务指标</h3><span className="dsx-sub">待项目确认的指标类别，不代表用户已确认具体数值</span></div>
          <div className="dsx-table"><table>
            <thead><tr><th style={{ width: 56 }}>编号</th><th style={{ width: 96 }}>分组</th><th style={{ width: 120 }}>指标</th><th>需确认的问题</th><th>填写提示</th></tr></thead>
            <tbody>{report.core_indicators.map((m: any, i: number, all: any[]) => (
              <tr key={m.no}><td className="dsx-mono">{m.no}</td>{(i === 0 || all[i - 1].group !== m.group) && <td className="dsx-group" rowSpan={all.filter((x: any) => x.group === m.group).length}>{m.group}</td>}<td><strong>{m.title}</strong></td><td>{m.question}</td><td className="dsx-sub">{m.hint}</td></tr>
            ))}</tbody>
          </table></div>
        </section>

        <div className="dsx-grid-2">
          <section className="dsx-card">
            <div className="dsx-card-head"><h3>网络连通性检查</h3><Chip tone="warn">{report.manual_network_check.status}</Chip></div>
            <div className="dsx-cmd"><span>Windows</span><code>{report.manual_network_check.windows}</code></div>
            <div className="dsx-cmd"><span>Linux</span><code>{report.manual_network_check.linux}</code></div>
            <p className="dsx-sub dsx-mt-sm">{report.manual_network_check.note}</p>
          </section>
          <section className="dsx-card">
            <div className="dsx-card-head"><h3>分析范围与责任边界</h3></div>
            <ul className="dsx-blist">{report.scope_boundary.map((t: string, i: number) => <li key={i}>{t}</li>)}</ul>
          </section>
        </div>

        <div className="dsx-actionbar">
          <span className="dsx-sub">审阅需求分析报告后，进入同步方案规划。</span>
          <button type="button" className="dsx-btn dsx-btn-dark" onClick={generateSyncPlan}>规划同步方案</button>
        </div>
      </div>
    );
  }

  /* ------------------------------ 同步方案 ------------------------------ */
  const docs = useMemo(() => {
    const m = syncPlan?.result?.matches || {};
    return (["plan", "mapping", "risk"] as const).map((key) => ({ key, match: m[key], ...renderMarkdown(m[key]?.content || "", "dsx-doc-" + key) }));
  }, [syncPlan]);
  let planPage: React.ReactNode;
  if (!syncPlan) {
    planPage = empty("plan", "尚未生成同步方案", reqReport ? "需求分析报告已生成，可以继续规划同步方案。" : "请先完成项目信息并生成需求分析报告。",
      reqReport
        ? <button type="button" className="dsx-btn dsx-btn-dark" onClick={generateSyncPlan}>规划同步方案</button>
        : <button type="button" className="dsx-btn dsx-btn-dark" onClick={() => go("project")}>前往项目信息</button>);
  } else {
    const r = syncPlan.result, p = r.project;
    const readyTone = r.readiness === "READY_FOR_REVIEW" ? "ok" : r.readiness === "REVIEW_REQUIRED" ? "warn" : "bad";
    const DOC_META = { plan: { title: "同步规划方案", icon: "plan", empty: "当前项目暂无对应的同步规划资料。" }, mapping: { title: "数据类型映射建议", icon: "mapping", empty: "当前项目暂无对应的数据类型映射资料。" }, risk: { title: "风险评估报告", icon: "risk", empty: "当前项目暂无对应的风险评估资料。" } } as const;
    const gradeTone = (g?: string) => (g === "EXACT" ? "ok" : g === "CONDITIONAL" ? "warn" : "bad");
    const cur = docs.find((d) => d.key === docTab)!;
    planPage = (
      <div className="dsx-stack">
        <section className="dsx-card dsx-hero">
          <div className="dsx-hero-main">
            <div className="dsx-chips"><Chip tone={readyTone}>{r.readiness_label}</Chip></div>
            <h2>{p.scenario_code} {p.scenario_title}</h2>
            <dl className="dsx-meta">
              <div><dt>项目</dt><dd>{p.name}<small>{p.project_id}</small></dd></div>
              <div><dt>链路</dt><dd><Route p={p} /></dd></div>
              <div><dt>生成时间</dt><dd>{fmtTime(syncPlan.generatedAt)}</dd></div>
            </dl>
          </div>
          <div className="dsx-menu">
            <button type="button" className="dsx-btn dsx-btn-dark" aria-expanded={exportOpen} onClick={() => setExportOpen((v) => !v)}>
              <img src={ICONS.download} alt="" className="dsx-btn-ico" />导出报告<span className="dsx-caret">▾</span>
            </button>
            {exportOpen && (
              <div className="dsx-menu-list" role="menu">
                <button type="button" role="menuitem" onClick={() => exportDoc("requirements")}>需求分析报告</button>
                <button type="button" role="menuitem" onClick={() => exportDoc("solution")}>同步方案规划报告</button>
                <button type="button" role="menuitem" onClick={() => exportDoc("risks")}>附录 · 风险报告</button>
                <button type="button" role="menuitem" onClick={() => exportDoc("mapping")}>附录 · 数据类型映射建议</button>
                <small>Markdown 格式（.md）</small>
              </div>
            )}
          </div>
        </section>

        {r.warnings.length > 0 && (
          <section className="dsx-card dsx-warn">
            <div className="dsx-card-head"><h3>适用性警告</h3><Chip tone="warn">需要人工评审</Chip></div>
            <ul className="dsx-blist">{r.warnings.map((w: string, i: number) => <li key={i}>{w}</li>)}</ul>
          </section>
        )}

        <div className="dsx-doc-tabs" role="tablist">
          {docs.map((d) => {
            const meta = DOC_META[d.key];
            return (
              <button key={d.key} type="button" role="tab" aria-selected={docTab === d.key} className={"dsx-doc-tab" + (docTab === d.key ? " is-on" : "")} onClick={() => setDocTab(d.key)}>
                <Icon name={meta.icon} />
                <span className="dsx-doc-tab-text">
                  <strong>{meta.title}</strong>
                  <small>{d.match ? d.match.title : "暂无资料"}</small>
                </span>
                {d.match ? <Chip tone={gradeTone(d.match.grade)}>{d.match.grade_label}</Chip> : <Chip tone="bad">暂无资料</Chip>}
              </button>
            );
          })}
        </div>

        {!cur.match ? empty(DOC_META[cur.key].icon, DOC_META[cur.key].title, DOC_META[cur.key].empty, null) : (
          <section className="dsx-card dsx-doc">
            <aside className="dsx-doc-side">
              <div className="dsx-doc-block">
                <span className="dsx-label">适用性</span>
                <div className="dsx-chips"><Chip tone={gradeTone(cur.match.grade)}>{cur.match.grade_label}</Chip><Chip>{cur.match.target_scope_label}</Chip></div>
                <p className="dsx-sub">{String(cur.match.target_scope || "未说明").replace(/\*\*/g, "")}</p>
              </div>
              <div className="dsx-doc-block">
                <span className="dsx-label">适用性说明</span>
                <ul className="dsx-clist dsx-clist-sm">{cur.match.reasons.map((t: string, i: number) => <li key={i}>{t}</li>)}</ul>
              </div>
              {cur.toc.length > 0 && (
                <nav className="dsx-doc-block dsx-toc" aria-label="文档目录">
                  <span className="dsx-label">目录</span>
                  {cur.toc.map((t) => <button type="button" key={t.id} onClick={() => document.getElementById(t.id)?.scrollIntoView({ behavior: "smooth", block: "start" })}>{t.text}</button>)}
                </nav>
              )}
            </aside>
            <article className="dsx-md">
              <h2 className="dsx-md-title">{cur.match.title}</h2>
              {cur.nodes}
            </article>
          </section>
        )}
        <p className="dsx-footnote"><Icon name="shield" size="sm" />{r.note}</p>
      </div>
    );
  }

  /* ------------------------------ 外框 ------------------------------ */
  const tabs: { id: Page; label: string; no?: string; done?: boolean }[] = [
    { id: "overview", label: "概览" },
    ...steps.map((s) => ({ id: s.id, label: s.label, no: s.no, done: s.done })),
  ];
  return (
    <div className="dsx" aria-label="瀚高同步技术专家">
      {page !== "overview" && (
        <div className="dsx-crumbs">
          <button type="button" className="dsx-crumb-back" onClick={() => go("overview")}>← 概览</button>
          <nav className="dsx-crumb-steps" aria-label="同步评估步骤">
            {steps.map((t, i) => (
              <React.Fragment key={t.id}>
                {i > 0 && <span className="dsx-crumb-sep" aria-hidden="true">›</span>}
                <button type="button" className={"dsx-crumb" + (page === t.id ? " is-on" : "") + (t.done ? " is-done" : "")} aria-current={page === t.id ? "step" : undefined} onClick={() => go(t.id)}>
                  <span className="dsx-tab-no">{t.done && page !== t.id ? "✓" : t.no}</span>{t.label}
                </button>
              </React.Fragment>
            ))}
          </nav>
          <div className="dsx-head-actions">
            {demoActive
              ? <><Chip tone="brand">示例演示 · 未执行现场检查</Chip><button type="button" className="dsx-btn dsx-btn-sm" onClick={exitDemo}>退出演示</button></>
              : <button type="button" className="dsx-btn dsx-btn-sm" onClick={loadDemo}>加载示例项目</button>}
          </div>
        </div>
      )}

      {notice && page !== "overview" && (
        <div className="dsx-notice" role="status">
          <span>{notice}</span>
          <button type="button" aria-label="关闭提示" onClick={() => setNotice("")}>×</button>
        </div>
      )}

      <main className="dsx-body">
        {page === "overview" && overview}
        {page === "project" && projectPage}
        {page === "requirements" && requirementPage}
        {page === "plan" && planPage}
      </main>
    </div>
  );
}
