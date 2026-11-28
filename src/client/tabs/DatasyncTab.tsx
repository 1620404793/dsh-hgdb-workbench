import React from "react";
import { createSyncExpert } from "../datasync/panel.generated.js";

/**
 * 「同步」页签：内嵌「瀚高同步技术专家」面板（需求分析、同步规划、风险评估、类型映射）。
 *
 * <p>面板为纯前端，随包内嵌知识库，不调用工作台接口、不连接数据库、不执行同步。
 * 它自带完整样式（全部限定在 `.syncscope-panel` 内），工作台样式在 styles.ts 中以该类为
 * 作用域下边界，不会渗入面板。
 *
 * <p>面板组件在首次进入本页签时才创建：生成模块里内嵌了约 600KB 的知识库，
 * 不进入页签就不付出解析成本。
 */
let panel: React.ComponentType | null = null;

function syncExpertPanel(): React.ComponentType {
  if (!panel) panel = createSyncExpert(React).SyncExpertPanel;
  return panel;
}

export function DatasyncTab() {
  const SyncExpertPanel = syncExpertPanel();
  return (
    <div className="hgdb-datasync">
      <SyncExpertPanel />
    </div>
  );
}
