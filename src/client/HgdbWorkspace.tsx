import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useWorkspace } from "./useWorkspace.tsx";
import { styles } from "./styles.ts";
import { allTabs, tabs, type Tab } from "./types.ts";
import { OverviewTab } from "./tabs/OverviewTab.tsx";
import { DatasourceTab } from "./tabs/DatasourceTab.tsx";
import { MonitorTab } from "./tabs/MonitorTab.tsx";
import { InspectionTab } from "./tabs/InspectionTab.tsx";
import { SyncTab } from "./tabs/SyncTab.tsx";
import { DatasyncTab } from "./tabs/DatasyncTab.tsx";
import { RewriteTab } from "./tabs/RewriteTab.tsx";
import { AgentTab } from "./tabs/AgentTab.tsx";
import { SettingsTab } from "./tabs/SettingsTab.tsx";
import { RuntimeSetup } from "./components/RuntimeSetup.tsx";

/** Sidebar navigation for the eight business tabs (mirrors the tab bar). */
const TAB_ICONS: Record<Tab, string> = {
  总览: "▦",
  数据源: "◈",
  监控: "◉",
  巡检: "◇",
  同步: "⇋",
  迁移: "⇄",
  "SQL 改写": "⌘",
  Agent: "✦",
  配置中心: "⚙",
};

export function HgdbWorkspace() {
  const state = useWorkspace();
  const {
    tab,
    setTab,
    busy,
    error,
    notice,
    act,
    refresh,
    setResult,
    setError,
    setNotice,
  } = state;

  // Keep every visited tab panel mounted; only hide the inactive ones.
  // Tracked via an effect so all setTab paths (including child buttons) are covered.
  const [visited, setVisited] = useState<Tab[]>([tab]);
  useEffect(() => {
    setVisited((prev) => (prev.includes(tab) ? prev : [...prev, tab]));
  }, [tab]);

  // Pre-warm the three heavy panels during browser idle time so the very
  // first click on 监控/巡检/SQL 改写 is instant. Skipped in test environments
  // (no requestIdleCallback), where eager mounting would cause text-query
  // ambiguity.
  useEffect(() => {
    if (!state.runtime?.available) return;
    const ric = (window as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void;
    }).requestIdleCallback;
    if (typeof ric !== "function") return;
    const handle = ric(
      () =>
        setVisited((prev) => {
          const wanted: Tab[] = ["监控", "巡检", "SQL 改写"];
          return wanted.every((name) => prev.includes(name))
            ? prev
            : Array.from(new Set([...prev, ...wanted]));
        }),
      { timeout: 1500 },
    );
    return () => {
      const cic = (window as unknown as {
        cancelIdleCallback?: (h: unknown) => void;
      }).cancelIdleCallback;
      if (typeof cic === "function") cic(handle);
    };
  }, [Boolean(state.runtime?.available)]);

  // Underline indicator that slides between tabs so the bar reads as one
  // continuous strip instead of separated buttons. Measured from the live DOM
  // (offsetLeft/offsetWidth are 0 in jsdom, which is harmless for tests).
  const tabStripRef = useRef<HTMLElement>(null);
  const tabButtonRefs = useRef<Partial<Record<Tab, HTMLButtonElement | null>>>(
    {},
  );
  const [indicator, setIndicator] = useState<{ left: number; width: number }>({
    left: 0,
    width: 0,
  });

  useLayoutEffect(() => {
    const reposition = () => {
      const button = tabButtonRefs.current[tab];
      if (button) {
        setIndicator({ left: button.offsetLeft, width: button.offsetWidth });
      } else {
        // 隐藏页签（如「迁移」）在导航里没有按钮：收起下划线，不停留在上一个页签下面。
        setIndicator({ left: 0, width: 0 });
      }
    };
    reposition();
    window.addEventListener("resize", reposition);
    return () => window.removeEventListener("resize", reposition);
  }, [tab]);

  const go = (name: Tab) => {
    setTab(name);
    setResult(undefined);
  };

  /** Closes the result dialog; Escape inside the dialog also lands here. */
  function closeFeedback() {
    setError("");
    setNotice("");
  }

  const renderPanel = (name: Tab) => {
    switch (name) {
      case "总览":
        return <OverviewTab state={state} />;
      case "数据源":
        return <DatasourceTab state={state} />;
      case "监控":
        return <MonitorTab state={state} />;
      case "巡检":
        return <InspectionTab state={state} />;
      case "同步":
        return <DatasyncTab />;
      case "迁移":
        return <SyncTab state={state} />;
      case "SQL 改写":
        return <RewriteTab state={state} />;
      case "Agent":
        return <AgentTab state={state} />;
      case "配置中心":
        return <SettingsTab state={state} />;
    }
  };

  return (
    <section className="hgdb fw-shell">
      <style>{styles}</style>

      {/* Main area — top bar, tab navigation, scrollable body. */}
      <div className="fw-main">
        <header className="fw-topbar">
          <div className="fw-crumb">
            <strong>HGDB 工作台</strong>
          </div>
          <div className="fw-topbar-right">
            <button disabled={busy} onClick={() => void act(refresh)}>
              刷新
            </button>
          </div>
        </header>

        <nav
          className="fw-tabs"
          aria-label="工作台业务导航"
          role="tablist"
          ref={tabStripRef}
        >
          {tabs.map((name) => (
            <button
              role="tab"
              className={tab === name ? "fw-tab active" : "fw-tab"}
              aria-selected={tab === name}
              data-icon={TAB_ICONS[name]}
              key={name}
              ref={(node) => {
                tabButtonRefs.current[name] = node;
              }}
              onClick={() => go(name)}
            >
              {name}
            </button>
          ))}
          <span
            aria-hidden="true"
            className="fw-tab-ink"
            style={{
              left: indicator.left,
              width: indicator.width,
            }}
          />
        </nav>

        <div className="fw-body">
          <RuntimeSetup initial={state.runtime} ready={refresh} />
          {busy && (
            <div role="status" className="hgdb-banner">
              正在处理，请稍候…
            </div>
          )}
          {error && (
            <div
              className="modal-wrap open"
              onClick={(e) => {
                if (e.target === e.currentTarget) closeFeedback();
              }}
            >
              <section
                className="modal"
                role="alertdialog"
                aria-modal="true"
                aria-labelledby="hgdb-result-dialog-title"
                onKeyDown={(e) => {
                  if (e.key === "Escape") closeFeedback();
                }}
              >
                <div className="modal-head">
                  <h2 id="hgdb-result-dialog-title">操作失败</h2>
                  <button aria-label="关闭提示" onClick={closeFeedback}>
                    关闭
                  </button>
                </div>
                <p role="alert" className="hgdb-banner error" style={{ margin: 0 }}>
                  {error}
                </p>
                <div className="modal-foot">
                  <button className="primary" onClick={closeFeedback}>
                    我知道了
                  </button>
                </div>
              </section>
            </div>
          )}
          {notice && !error && (
            <div
              className="modal-wrap open"
              onClick={(e) => {
                if (e.target === e.currentTarget) closeFeedback();
              }}
            >
              <section
                className="modal"
                role="alertdialog"
                aria-modal="true"
                aria-labelledby="hgdb-result-dialog-title"
                onKeyDown={(e) => {
                  if (e.key === "Escape") closeFeedback();
                }}
              >
                <div className="modal-head">
                  <h2 id="hgdb-result-dialog-title">操作完成</h2>
                  <button aria-label="关闭提示" onClick={closeFeedback}>
                    关闭
                  </button>
                </div>
                <p role="status" style={{ margin: 0 }}>
                  {notice}
                </p>
                <div className="modal-foot">
                  <button className="primary" onClick={closeFeedback}>
                    我知道了
                  </button>
                </div>
              </section>
            </div>
          )}

          <main role="tabpanel" aria-label={tab}>
            {Boolean(state.runtime?.available) && allTabs.map((name) => {
              // Current tab renders immediately; visited ones stay mounted but hidden.
              if (name !== tab && !visited.includes(name)) return null;
              return (
                <div
                  key={name}
                  role="tabpanel"
                  aria-label={name}
                  aria-hidden={name !== tab}
                  style={{ display: name === tab ? undefined : "none" }}
                >
                  {renderPanel(name)}
                </div>
              );
            })}
          </main>
        </div>
      </div>
    </section>
  );
}
