import React, { useMemo, useState } from "react";
import { formatSql, highlightSql } from "./SqlHighlight.tsx";

/**
 * 只读 DDL / SQL 代码块：语法高亮 + 可选格式化。
 *
 * <p>只读场景（改写报告、结构迁移报告、对象详情、同步证据）过去都是裸 `<pre>`：
 * 关键字、类型、字符串全是一个颜色，几百行 DDL 里找一处改了哪一列只能逐字扫。
 * 这里统一走一份实现，颜色词表与在线编辑器共用，避免两处高亮规则分叉。
 *
 * <p>格式化是**纯显示**的：接受格式化只改变这一块的排版，组件本身从不修改、也不回写
 * 传入的 `sql`。复制、导出、执行仍用调用方持有的原文，这里渲染的只是它的一个视图。
 * 所以格式化按钮旁边必须给出这句话，否则用户会以为结构迁移执行的就是排版后的语句。
 */
export function SqlCodeBlock({
  sql,
  emptyText = "（没有记录 SQL）",
  className,
  ariaLabel = "SQL",
  /** 是否提供「格式化 / 原文」切换。 */
  formatToggle = true,
}: {
  sql: string | null | undefined;
  emptyText?: string;
  /** 透传到 `<pre>`，沿用调用点既有的气泡样式（`rw-detail-code` / `v3-code`）。 */
  className?: string;
  ariaLabel?: string;
  formatToggle?: boolean;
}) {
  /**
   * 原文不做 trim。
   *
   * <p>这里显示的是"将要执行的那份语句"，首尾空白属于它的一部分。裁掉会让人以为
   * 保存下来的文本也被裁过（实际上没有），而且空态判定用 `trim()` 就足够了 ——
   * 判定归判定，展示归展示，不拿展示去顺手改值。
   */
  const source = sql ?? "";
  const hasContent = source.trim().length > 0;
  /**
   * 默认就看原始文本。
   *
   * <p>不默认格式化有两个原因：一是用户可能刚在别处按自己的习惯排过版，进来又被
   * 换一套排版会让人怀疑内容被改了；二是"我看的就是执行的那一份"这件事本身有价值。
   * 想看整齐的结构，主动点一下即可。
   */
  const [formatted, setFormatted] = useState(false);
  const pretty = useMemo(() => formatSql(source), [source]);
  const text = formatted && pretty ? pretty : source;
  const cls = `sql-code${className ? ` ${className}` : ""}`;

  if (!hasContent) return <pre className={cls}>{emptyText}</pre>;

  return (
    <div className="sql-code-wrap">
      {formatToggle && pretty && (
        <div className="sql-code-tools">
          <span className="sql-code-note">
            {formatted ? "格式化仅为显示，复制与执行仍用原文" : ""}
          </span>
          <button
            type="button"
            className="sql-code-toggle"
            aria-pressed={formatted}
            title={
              formatted
                ? "显示原始文本（与保存、执行的内容逐字一致）"
                : "按括号与逗号重排显示，不改变原文"
            }
            onClick={() => setFormatted((on) => !on)}
          >
            {formatted ? "原文" : "格式化"}
          </button>
        </div>
      )}
      <pre className={cls} aria-label={ariaLabel} aria-readonly="true">
        <code>{highlightSql(text)}</code>
      </pre>
    </div>
  );
}