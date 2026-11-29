import type React from "react";
import type { SyncExpertLogic } from "./SyncExpertView.tsx";

/** 内嵌的「瀚高同步技术专家」版本号（来自 vendor/hgdb_datasync/package.json）。 */
export declare const DATASYNC_VERSION: string;

/**
 * 用宿主提供的 React 实例创建「瀚高同步技术专家」面板组件。
 * 实现由 scripts/build-datasync.mjs 从 vendor/hgdb_datasync 生成。
 *
 * <p>形参用默认导入的 {@code typeof React}，与调用方 {@code DatasyncTab.tsx} 的
 * {@code import React from "react"} 保持同一类型。此前写成 {@code import type * as React}
 * （命名空间类型），在 esModuleInterop 下它不含 {@code default}，与默认导入类型不兼容，
 * 于是每次 typecheck 都报 TS2345「Property 'default' is missing」。
 */
export declare function createSyncExpert(react: typeof React): {
  SyncExpertPanel: React.ComponentType;
  /** 分析逻辑，供工作台版界面 SyncExpertView 使用。 */
  logic: SyncExpertLogic;
};
