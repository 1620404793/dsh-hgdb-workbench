/**
 * 只为 `createPortal` 补最小声明。
 *
 * 项目依赖里没有 @types/react-dom，而菜单需要 Portal 到 body：
 * 任务卡片带 transform，会创建新的包含块，使 fixed 相对卡片而非视口定位，
 * 菜单坐标会整体偏移卡片左边距。这里只声明实际用到的一个成员，
 * 避免为单个函数引入整套 react-dom 类型。
 */
declare module "react-dom" {
  import type { ReactNode } from "react";
  export function createPortal(
    children: ReactNode,
    container: Element | DocumentFragment,
    key?: string | number | null,
  ): ReactNode;
}