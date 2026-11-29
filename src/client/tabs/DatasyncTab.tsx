import React from "react";
import { createSyncExpert, DATASYNC_VERSION } from "../datasync/panel.generated.js";
import { SyncExpertView, type SyncExpertLogic } from "../datasync/SyncExpertView.tsx";

/**
 * 「同步」页签：瀚高同步技术专家（需求分析、同步规划、风险评估、类型映射）。
 *
 * <p>界面是工作台风格的 SyncExpertView；分析逻辑与内嵌知识库来自
 * vendor/hgdb_datasync（经 scripts/build-datasync.mjs 生成），原样复用。
 * 纯前端：不调用工作台接口、不连接数据库、不执行同步。
 *
 * <p>样式在 datasync/datasync.css，全部以 .dsx 开头；工作台样式在 styles.ts 中以
 * .dsx 为作用域下边界，不会渗入。
 *
 * <p>逻辑在首次进入本页签时才创建：生成模块里内嵌了约 600KB 的知识库，
 * 不进入页签就不付出解析成本。
 */
let logic: SyncExpertLogic | null = null;

function syncExpertLogic(): SyncExpertLogic {
  if (!logic) logic = createSyncExpert(React).logic;
  return logic;
}

export function DatasyncTab() {
  return (
    <div className="hgdb-datasync">
      <SyncExpertView logic={syncExpertLogic()} version={DATASYNC_VERSION} />
    </div>
  );
}
