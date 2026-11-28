import React, { useMemo, useState } from "react";
import { diffSql, type DiffRow } from "./RewriteDiff.ts";
import { highlightSql } from "./SqlHighlight.tsx";

/**
 * Side-by-side line diff between the source SQL and the candidate.
 *
 * Three choices worth knowing:
 *  1. It renders aligned rows rather than two independent scrollers, so "line 12 of the source"
 *     and "line 12 of the candidate" are physically the same row on screen. Aligning by scroll
 *     position only works while both sides happen to have equal line counts.
 *  2. Unchanged runs collapse to a single "N 行未变化" strip. A 200-line table definition is
 *     mostly unchanged and the four changed lines are what the operator is looking for.
 *  3. Highlighting is applied inline inside each cell instead of through the editor's
 *     backdrop-overlay. The overlay needs one layout for the textarea and another for the
 *     highlight layer; here both sides are plain text, so the tokens can be coloured in place
 *     without touching row alignment. The row tint (added / removed / changed) still comes from
 *     the cell background, so a coloured keyword never hides which line moved.
 */
const COLLAPSE_ABOVE = 8;

interface Segment {
  unchanged: boolean;
  rows: DiffRow[];
}

function segmentRows(rows: DiffRow[]): Segment[] {
  const segments: Segment[] = [];
  for (const row of rows) {
    const unchanged = row.kind === "equal";
    const last = segments[segments.length - 1];
    if (last && last.unchanged === unchanged) last.rows.push(row);
    else segments.push({ unchanged, rows: [row] });
  }
  return segments;
}

export function RewriteDiffView({
  source,
  candidate,
  cursor,
  onPick,
}: {
  source: string;
  candidate: string;
  /** Source offset the operator asked to jump to, expressed as a 1-based line number. */
  cursor?: number | null;
  onPick?: (line: number) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const summary = useMemo(() => diffSql(source, candidate), [source, candidate]);

  if (!source.trim() || !candidate.trim())
    return (
      <p className="rw-diff-empty">
        两侧都有内容后才显示差异。先在一键转换生成候选，或在右侧手工粘贴目标 SQL。
      </p>
    );

  if (summary.identical)
    return (
      <div className="rw-diff-summary">
        <span className="rw-diff-stat equal">
          <strong>{summary.rows.length}</strong> 行完全一致
        </span>
        <span className="small-muted">源语句与候选逐行相同，未发生改写。</span>
      </div>
    );

  const segments = segmentRows(summary.rows);
  return (
    <div className="rw-diff">
      <div className="rw-diff-summary">
        <span className="rw-diff-stat change">
          <strong>{summary.changed}</strong> 行改写
        </span>
        <span className="rw-diff-stat insert">
          <strong>{summary.inserted}</strong> 行新增
        </span>
        <span className="rw-diff-stat delete">
          <strong>{summary.deleted}</strong> 行删除
        </span>
        {summary.approximate && (
          <span className="rw-diff-stat warn">脚本过长，按行位置比对，未做最小编辑距离</span>
        )}
        <span className="rw-diff-heads">
          <span>原始 SQL</span>
          <span>目标 SQL（候选）</span>
        </span>
      </div>
      <div className="rw-diff-body" role="table" aria-label="源 SQL 与候选逐行差异">
        {segments.map((segment, index) => {
          if (segment.unchanged && !showAll && segment.rows.length > COLLAPSE_ABOVE)
            return (
              <button
                key={`gap-${index}`}
                className="rw-diff-gap"
                onClick={() => setShowAll(true)}
                title="展开全部未变化行"
              >
                ⋯ {segment.rows.length} 行未变化，点击展开
              </button>
            );
          return segment.rows.map((row) => (
            <div
              key={`${row.kind}-${row.leftNo ?? "x"}-${row.rightNo ?? "y"}`}
              className={`rw-diff-row ${row.kind}`}
            >
              <span className="rw-diff-no">{row.leftNo ?? ""}</span>
              <code
                className={`rw-diff-cell ${row.kind}`}
                onClick={() => row.leftNo && onPick?.(row.leftNo)}
              >
                {row.left ? highlightSql(row.left) : "\u00a0"}
              </code>
              <span className="rw-diff-no">{row.rightNo ?? ""}</span>
              <code className={`rw-diff-cell ${row.kind}`}>
                {row.right ? highlightSql(row.right) : "\u00a0"}
              </code>
              {cursor && row.leftNo === cursor && (
                <span className="rw-diff-cursor" aria-hidden="true" />
              )}
            </div>
          ));
        })}
      </div>
    </div>
  );
}