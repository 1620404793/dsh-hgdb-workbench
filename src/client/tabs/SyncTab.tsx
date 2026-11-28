/**
 * 异构数据同步中心（唯一正式入口）。
 *
 * 用户界面上只有一个概念：迁移任务。创建任务不等于执行任务；保存只写配置，
 * 预检只读，开始执行由后端原子创建执行快照并入队。列表、编辑器、规则集均调用真实 API。
 */
import React, { useEffect, useState } from "react";
import { getTask, type TaskDetail } from "../syncClient.ts";
import type { WorkspaceState } from "../useWorkspace.tsx";
import { SyncMappingRules } from "../components/SyncMappingRules.tsx";
import { MigrationTaskEditor } from "../components/sync/MigrationTaskEditor.tsx";
import { ProductionTaskList as MigrationTaskList } from "../components/sync/ProductionTaskList.tsx";
import { Overlay } from "../components/sync/Overlay.tsx";
import { SyncSummaryCard } from "../components/sync/SyncSummaryCard.tsx";

type ViewKey = "tasks" | "rules";

export function SyncTab({ state }: { state: WorkspaceState }) {
  const [view, setView] = useState<ViewKey>("tasks");
  const [editing, setEditing] = useState<{ task: TaskDetail | null; key: number } | null>(
    null,
  );
  const [refreshToken, setRefreshToken] = useState(0);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!state.focusSyncTask) return;
    setView("tasks");
    setEditing(null);
    void getTask(state.focusSyncTask)
      .then((task) => setEditing({ task, key: Date.now() }))
      .catch((failure) => setError((failure as Error).message));
  }, [state.focusSyncTask]);

  function refresh() {
    setRefreshToken((current) => current + 1);
  }

  return (
    <section className="sy-demo">
      {/* 概览卡只服务列表视图：进入新建/编辑后隐藏，和映射规则页一样，
          让配置表单独占纵向空间。 */}
      {view === "tasks" && !editing && (
        <SyncSummaryCard refreshToken={refreshToken} />
      )}

      <div className="views-row">
        <div className="views" role="tablist">
          <button
            className={`sy-tab-btn${view === "tasks" ? " on" : ""}`}
            role="tab"
            aria-selected={view === "tasks"}
            onClick={() => {
              setView("tasks");
              setEditing(null);
            }}
          >
            迁移任务
          </button>
          <button
            className={`sy-tab-btn${view === "rules" ? " on" : ""}`}
            role="tab"
            aria-selected={view === "rules"}
            onClick={() => setView("rules")}
          >
            映射规则
          </button>
        </div>
        {view === "tasks" && !editing && (
          <div className="views-actions">
            <button className="btn sm sy-flat-btn" onClick={refresh}>
              刷新
            </button>
            <button
              className="btn primary sm sy-flat-btn"
              onClick={() => setEditing({ task: null, key: Date.now() })}
            >
              新建迁移任务
            </button>
          </div>
        )}
      </div>

      {view === "tasks" &&
        (editing ? (
          <MigrationTaskEditor
            key={editing.key}
            state={state}
            task={editing.task}
            onSaved={(task) => {
              setEditing(null);
              refresh();
            }}
            onCancel={() => {
              setEditing(null);
              refresh();
            }}
          />
        ) : (
          <MigrationTaskList
            sources={state.sources ?? []}
            refreshToken={refreshToken}
            onNew={() => setEditing({ task: null, key: Date.now() })}
            onEdit={(task) => setEditing({ task, key: Date.now() })}
          />
        ))}

      {/* 规则页自带控制条与吸底保存条，卡片不再套 padding，表线才能贴到卡片边 */}
      {view === "rules" && (
        <div className="card sy-rules-card">
          <SyncMappingRules />
        </div>
      )}

      {/* 页面顶部不放错误/提示横幅：报错统一走弹窗。 */}
      {error && (
        <Overlay onClose={() => setError("")}>
          <div className="v3-mask">
            <section
              className="v3-modal"
              role="alertdialog"
              aria-modal="true"
              aria-label="提示"
              style={{ width: "min(560px, 94vw)" }}
            >
              <header>
                <h3>提示</h3>
              </header>
              <div className="v3-body">{error}</div>
              <footer>
                <button className="btn primary" onClick={() => setError("")}>
                  知道了
                </button>
              </footer>
            </section>
          </div>
        </Overlay>
      )}
    </section>
  );
}
