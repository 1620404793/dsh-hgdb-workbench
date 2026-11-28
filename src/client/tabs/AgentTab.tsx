import React, { useState } from "react";
import type { Agent } from "../api.ts";
import type { WorkspaceState } from "../useWorkspace.tsx";

const availabilityText: Record<string, string> = {
  READ_ONLY_BASELINE: "只读基础版",
  CANDIDATE_ANALYSIS: "候选分析",
  RUNNER_NOT_INSTALLED: "运行器未安装",
  AVAILABLE: "可用",
  DISABLED: "未启用",
};

/** Collapsed cards show this many headline capabilities; the rest live behind 展开. */
const COLLAPSED_ITEMS = 3;

/**
 * Agent ids kept out of the expert-card row even though the backend still
 * publishes them. The sync assistant is reached from the workbench's own
 * 「迁移」 tab instead, so showing a card here would advertise a second entry
 * point that no longer exists as a selectable preset.
 */
const HIDDEN_AGENT_IDS = new Set(["hgdb-sync"]);

/**
 * Per-agent accent.
 *
 * <p>Each specialist owns one hue so four cards are told apart at a glance
 * instead of reading the title. The palette is the iOS system colour set, and
 * `tint` is the same hue at very low alpha for the card wash — tinting the whole
 * surface rather than a coloured border is what makes a card read as belonging
 * to its agent without adding visual noise.
 */
const AGENT_STYLE: Record<
  string,
  { accent: string; tint: string; glow: string; icon: React.ReactNode }
> = {
  "hgdb-orchestrator": {
    accent: "#5E5CE6",
    tint: "rgba(94, 92, 230, 0.07)",
    glow: "rgba(94, 92, 230, 0.16)",
    icon: <path d="M12 3v3m0 12v3M3 12h3m12 0h3M6.3 6.3l2.1 2.1m7.2 7.2 2.1 2.1m0-11.4-2.1 2.1m-7.2 7.2-2.1 2.1" />,
  },
  "hgdb-monitor": {
    accent: "#0A84FF",
    tint: "rgba(10, 132, 255, 0.07)",
    glow: "rgba(10, 132, 255, 0.16)",
    icon: <path d="M3 13h3l2.5-6 3 12L14.5 11H21" />,
  },
  "hgdb-inspection": {
    accent: "#30B054",
    tint: "rgba(48, 176, 84, 0.07)",
    glow: "rgba(48, 176, 84, 0.16)",
    icon: (
      <>
        <path d="M12 3.2a8.8 8.8 0 1 0 9 8.8" />
        <path d="M21 5.5 12.4 14l-2.6-2.6" />
      </>
    ),
  },
  "hgdb-sync": {
    accent: "#FF9500",
    tint: "rgba(255, 149, 0, 0.08)",
    glow: "rgba(255, 149, 0, 0.18)",
    icon: <path d="M4 8h13l-3-3m3 3-3 3M20 16H7l3-3m-3 3 3 3" />,
  },
  "hgdb-rewrite": {
    accent: "#AF52DE",
    tint: "rgba(175, 82, 222, 0.08)",
    glow: "rgba(175, 82, 222, 0.18)",
    icon: (
      <>
        <path d="M8 5 4 9l4 4M4 9h11a5 5 0 0 1 0 10h-3" />
        <circle cx="17.5" cy="6.5" r="1.6" />
      </>
    ),
  },
};

/** Neutral fallback so an unknown preset still renders a coherent card. */
const FALLBACK_STYLE = {
  accent: "#8E8E93",
  tint: "rgba(142, 142, 147, 0.07)",
  glow: "rgba(142, 142, 147, 0.16)",
  icon: <circle cx="12" cy="12" r="7" />,
};

function styleOf(agent: Agent) {
  return AGENT_STYLE[agent.id] ?? FALLBACK_STYLE;
}

function AgentIcon({ agent }: { agent: Agent }) {
  const style = styleOf(agent);
  return (
    <span
      className="ag-icon"
      style={{
        background: `linear-gradient(160deg, ${style.accent} 0%, ${style.accent}CC 100%)`,
        boxShadow: `0 6px 16px -6px ${style.glow}`,
      }}
      aria-hidden="true"
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="#fff"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {style.icon}
      </svg>
    </span>
  );
}

/** A chevron that rotates, so the disclosure state is readable at a glance. */
function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      className={`ag-chevron${open ? " is-open" : ""}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

/**
 * 四个 Agent 的能力卡片。
 *
 * <p>折叠态只显示三行业务能力，点「查看能力全貌」后按分组展开全部能力与能力边界。
 * 卡片上不出现任何工具方法名、参数或工具数量：操作者看到的是「能查巡检报告」这类
 * 业务表述，工具作用域由后端与 preset 决定（AGENTS.md §4.2）。
 *
 * <p>视觉按 iOS 风格组织：每张卡有自己的系统色（图标渐变 + 极淡整卡染色），
 * 大圆角、柔和投影、胶囊按钮与旋转箭头。颜色只承担识别，不承担状态语义 ——
 * 状态仍由 availability 文案表达。
 */
export function AgentTab({ state }: { state: WorkspaceState }) {
  const visibleAgents = state.agents.filter(
    (agent) => !HIDDEN_AGENT_IDS.has(agent.id),
  );
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  function toggle(id: string) {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  return (
    <>
      {/* Expert cards only. The explanatory copy and the "configuration not open
          yet" notice are deliberately absent: the cards already say what each
          assistant can do and what it cannot, so a paragraph above them repeated
          the same thing in prose and pushed the cards below the fold. */}
      {!visibleAgents.length ? (
        <div className="hgdb-empty">尚未从本地服务读取到助手能力</div>
      ) : (
        <section className="ag-row" aria-label="Agent 专家">
          {visibleAgents.map((agent) => {
            const open = expanded.has(agent.id);
            const headline = agent.headline ?? [];
            const style = styleOf(agent);
            return (
              <article
                className={`ag-card${open ? " is-open" : ""}`}
                key={agent.id}
                style={
                  {
                    "--ag-accent": style.accent,
                    "--ag-tint": style.tint,
                    "--ag-glow": style.glow,
                  } as React.CSSProperties
                }
              >
                <header className="ag-head">
                  <AgentIcon agent={agent} />
                  <div className="ag-title">
                    <strong>{agent.name}</strong>
                    <span className="ag-badge">
                      {availabilityText[agent.availability] ??
                        agent.availability}
                    </span>
                  </div>
                </header>
                {agent.description ? (
                  <p className="ag-desc">{agent.description}</p>
                ) : null}
                <ul className="ag-list">
                  {headline.slice(0, COLLAPSED_ITEMS).map((ability) => (
                    <li key={ability}>
                      <span className="ag-dot" aria-hidden="true" />
                      {ability}
                    </li>
                  ))}
                </ul>
                {open ? (
                  <div className="ag-full">
                    {agent.groups?.map((group) => (
                      <section key={group.title}>
                        <h4>
                          <span className="ag-bar" aria-hidden="true" />
                          {group.title}
                        </h4>
                        <ul className="ag-list">
                          {group.items.map((item) => (
                            <li key={item}>
                              <span className="ag-dot" aria-hidden="true" />
                              {item}
                            </li>
                          ))}
                        </ul>
                      </section>
                    ))}
                    {agent.limits?.length ? (
                      <section className="ag-limits">
                        <h4>
                          <span className="ag-bar warn" aria-hidden="true" />
                          能力边界
                        </h4>
                        <ul>
                          {agent.limits.map((limit) => (
                            <li key={limit}>{limit}</li>
                          ))}
                        </ul>
                      </section>
                    ) : null}
                  </div>
                ) : null}
                <footer className="ag-foot">
                  <span className="ag-count">
                    {agent.capabilityCount ?? 0} 项能力
                    {headline.length > COLLAPSED_ITEMS
                      ? ` · 默认 ${COLLAPSED_ITEMS} 项`
                      : ""}
                  </span>
                  <button
                    type="button"
                    className="ag-toggle"
                    aria-expanded={open}
                    aria-label={`${open ? "收起" : "查看能力全貌"} ${agent.name}`}
                    onClick={() => toggle(agent.id)}
                  >
                    {open ? "收起" : "查看能力全貌"}
                    <Chevron open={open} />
                  </button>
                </footer>
              </article>
            );
          })}
        </section>
      )}
    </>
  );
}

/** Re-exported so a card test can assert the collapsed summary width. */
export const collapsedItemCount = COLLAPSED_ITEMS;

export type { Agent };