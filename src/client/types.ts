/** 顶部导航显示的页签，顺序即导航顺序。 */
export const tabs = [
  "总览",
  "数据源",
  "监控",
  "巡检",
  "SQL 改写",
  "同步",
  "Agent",
  "配置中心",
] as const;
/**
 * 不在顶部导航显示、但仍可打开的页签。
 *
 * <p>「迁移」即原「同步」页（迁移任务、映射规则、CDC），暂时从导航隐藏；
 * 代码完整保留，总览里的迁移任务链接仍会打开它。重新开放时把它移回 tabs 即可。
 */
export const hiddenTabs = ["迁移"] as const;
/** 全部页签（可见 + 隐藏），用于面板渲染与类型约束。 */
export const allTabs = [...tabs, ...hiddenTabs] as const;
export type Tab = (typeof allTabs)[number];
