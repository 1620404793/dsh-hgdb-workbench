import React, { useRef } from "react";
import { highlightSql } from "./SqlHighlight.tsx";

/**
 * SQL textarea with a highlighted, scroll-synchronised backdrop.
 *
 * 词表与只读代码块共用 {@link highlightSql}：改写工作台的编辑器、改写报告里的
 * 只读 DDL、结构迁移的冻结步骤如果各带一份关键字表，同一条语句在三个地方会
 * 出现三种配色，用户第一反应是"这些内容不是同一份"。
 *
 * <p><b>这里刻意没有「格式化」按钮。</b>格式化在只读展示区（{@link SqlCodeBlock}）
 * 是纯显示层的事，点一下只换排版，复制与执行仍用原文。但在这个组件里，textarea
 * 里的内容就是**可保存、可提交**的值：一旦按钮把排版结果写回 `value`，用户的 SQL
 * 就被真正改掉了 —— 保存会生成一个新 revision、DDL 哈希会变、导出与执行拿到的都是
 * 被重排过的文本。而"只改显示不改值"在叠加式高亮编辑器里做不到：背板与 textarea
 * 必须逐字对齐，否则光标、选区、换行位置全部错位。
 *
 * <p>所以两条路只有一条是对的：要么让用户自己编辑（本组件，不做任何文本干预），
 * 要么只读展示（SqlCodeBlock，可切换排版）。不要把两者混在一个控件里。
 *
 * `lineNumbers` is opt-in: the rewrite workbench is a long-lived editor where a
 * gutter helps an operator talk about a diagnostic line, while compact embedded
 * editors (batch preview, diff panes) stay free of it.
 *
 * The numbers are rendered inside the highlighted backdrop, one block per
 * logical line, instead of in a separate gutter column. A separate gutter has to
 * guess each logical line's height and drifts as soon as a long line wraps; an
 * absolutely positioned number inside its own block always sits on the first
 * visual row and the block grows with the wrap. The textarea underneath keeps
 * soft wrapping, so a 900px panel no longer cuts long DDL mid-identifier.
 *
 * Known limit: block comments are highlighted per line, so only their first
 * line is tinted. Inline and line comments are exact.
 */
export function SqlEditor({
  ariaLabel,
  value,
  disabled,
  placeholder,
  lineNumbers = false,
  onChange,
}: {
  ariaLabel: string;
  value: string;
  disabled: boolean;
  placeholder?: string;
  lineNumbers?: boolean;
  onChange: (next: string) => void;
}) {
  const backdrop = useRef<HTMLPreElement>(null);
  const lines = value ? value.split("\n") : [];
  const showLines = lineNumbers && lines.length > 0;
  return (
    <span className={`sql-editor${showLines ? " with-lines" : ""}`}>
      <pre ref={backdrop} className="sql-backdrop" aria-hidden="true">
        <code>
          {showLines
            ? lines.map((line, index) => (
                <span
                  className="sql-line"
                  data-line={index + 1}
                  key={index}
                >
                  {highlightSql(line)}
                </span>
              ))
            : highlightSql(value)}
        </code>
      </pre>
      <textarea
        aria-label={ariaLabel}
        spellCheck={false}
        disabled={disabled}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onScroll={(e) => {
          if (backdrop.current) {
            backdrop.current.scrollTop = e.currentTarget.scrollTop;
            backdrop.current.scrollLeft = e.currentTarget.scrollLeft;
          }
        }}
      />
    </span>
  );
}