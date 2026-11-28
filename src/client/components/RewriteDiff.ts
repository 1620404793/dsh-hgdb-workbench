/**
 * Line-level comparison between the source SQL and the generated candidate.
 *
 * The reference tooling only counted changed lines (`SqlserverPgSqlDiffEngine`), which told an
 * operator "12 lines changed" without saying which ones. Because the whole point of this pane is
 * "see what the conversion did", the difference is computed as an LCS over lines and rendered as
 * a stable row list: equal rows keep both sides, changed rows pair up old/new, and inserts or
 * deletes leave one side empty.
 *
 * Bounded on purpose. A large script would make the LCS table quadratic in memory, so beyond
 * `MAX_LCS_LINES` the comparison degrades to positional pairing and says so in `approximate`. The
 * same limit exists in the reference implementation; it is kept rather than removed so an operator
 * never waits on a multi-second diff for a 5000-line package.
 */
export type DiffKind = "equal" | "change" | "insert" | "delete";

export interface DiffRow {
  kind: DiffKind;
  leftNo: number | null;
  rightNo: number | null;
  left: string;
  right: string;
}

export interface DiffSummary {
  rows: DiffRow[];
  changed: number;
  inserted: number;
  deleted: number;
  identical: boolean;
  approximate: boolean;
}

const MAX_LCS_LINES = 2000;

function linesOf(value: string): string[] {
  if (!value) return [];
  return value.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
}

/** Trims only trailing blank lines so a final newline does not register as a change. */
function trimmed(value: string): string[] {
  const lines = linesOf(value);
  while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
  return lines;
}

export function diffSql(source: string, candidate: string): DiffSummary {
  const left = trimmed(source);
  const right = trimmed(candidate);
  if (left.join("\n") === right.join("\n"))
    return {
      rows: left.map((line, i) => ({
        kind: "equal" as DiffKind,
        leftNo: i + 1,
        rightNo: i + 1,
        left: line,
        right: line,
      })),
      changed: 0,
      inserted: 0,
      deleted: 0,
      identical: true,
      approximate: false,
    };

  const approximate = left.length > MAX_LCS_LINES || right.length > MAX_LCS_LINES;
  if (approximate) return { ...positional(left, right), approximate: true };
  return { ...pairChanges(lcsRows(left, right)), approximate: false };
}

/**
 * The LCS only knows "this line disappeared, that line appeared". Reporting an edited line as one
 * delete plus one insert triples the counts an operator reads ("0 改写 / 2 新增 / 2 删除" for a
 * single changed column) and splits the old and new text across two rows, so the side-by-side
 * comparison loses the very thing it exists for. Adjacent delete/insert runs are therefore paired
 * positionally into one `change` row, and only the surplus stays as a pure insert or delete.
 */
function pairChanges(summary: Omit<DiffSummary, "approximate">): Omit<DiffSummary, "approximate"> {
  const rows: DiffRow[] = [];
  let changed = 0,
    inserted = 0,
    deleted = 0;
  let i = 0;
  while (i < summary.rows.length) {
    const row = summary.rows[i];
    if (row.kind === "equal") {
      rows.push(row);
      i++;
      continue;
    }
    // Collect the whole non-equal run: it may be deletes, inserts, or a delete block followed by
    // an insert block (LCS emits them in that order because deletes advance the left side first).
    const run: DiffRow[] = [];
    while (i < summary.rows.length && summary.rows[i].kind !== "equal") run.push(summary.rows[i++]);
    const removed = run.filter((r) => r.kind === "delete");
    const added = run.filter((r) => r.kind === "insert");
    const paired = Math.min(removed.length, added.length);
    for (let k = 0; k < paired; k++) {
      rows.push({
        kind: "change",
        leftNo: removed[k].leftNo,
        rightNo: added[k].rightNo,
        left: removed[k].left,
        right: added[k].right,
      });
      changed++;
    }
    for (let k = paired; k < removed.length; k++) {
      rows.push(removed[k]);
      deleted++;
    }
    for (let k = paired; k < added.length; k++) {
      rows.push(added[k]);
      inserted++;
    }
  }
  return { rows, changed, inserted, deleted, identical: rows.every((r) => r.kind === "equal") };
}

function positional(left: string[], right: string[]): Omit<DiffSummary, "approximate"> {
  const rows: DiffRow[] = [];
  let changed = 0,
    inserted = 0,
    deleted = 0;
  const max = Math.max(left.length, right.length);
  for (let i = 0; i < max; i++) {
    const l = i < left.length ? left[i] : null;
    const r = i < right.length ? right[i] : null;
    if (l === null) {
      rows.push({ kind: "insert", leftNo: null, rightNo: i + 1, left: "", right: r as string });
      inserted++;
    } else if (r === null) {
      rows.push({ kind: "delete", leftNo: i + 1, rightNo: null, left: l, right: "" });
      deleted++;
    } else if (l === r) {
      rows.push({ kind: "equal", leftNo: i + 1, rightNo: i + 1, left: l, right: r });
    } else {
      rows.push({ kind: "change", leftNo: i + 1, rightNo: i + 1, left: l, right: r });
      changed++;
    }
  }
  return {
    rows,
    changed,
    inserted,
    deleted,
    identical: changed === 0 && inserted === 0 && deleted === 0,
  };
}

function lcsRows(left: string[], right: string[]): Omit<DiffSummary, "approximate"> {
  const n = left.length,
    m = right.length;
  // Only the lengths are needed to walk back, and the table is bounded by MAX_LCS_LINES.
  const table: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      table[i][j] =
        left[i] === right[j]
          ? table[i + 1][j + 1] + 1
          : Math.max(table[i + 1][j], table[i][j + 1]);

  const rows: DiffRow[] = [];
  let changed = 0,
    inserted = 0,
    deleted = 0;
  let i = 0,
    j = 0;
  while (i < n && j < m) {
    if (left[i] === right[j]) {
      rows.push({ kind: "equal", leftNo: i + 1, rightNo: j + 1, left: left[i], right: right[j] });
      i++;
      j++;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      rows.push({ kind: "delete", leftNo: i + 1, rightNo: null, left: left[i], right: "" });
      deleted++;
      i++;
    } else {
      rows.push({ kind: "insert", leftNo: null, rightNo: j + 1, left: "", right: right[j] });
      inserted++;
      j++;
    }
  }
  while (i < n) {
    rows.push({ kind: "delete", leftNo: i + 1, rightNo: null, left: left[i], right: "" });
    deleted++;
    i++;
  }
  while (j < m) {
    rows.push({ kind: "insert", leftNo: null, rightNo: j + 1, left: "", right: right[j] });
    inserted++;
    j++;
  }
  return {
    rows,
    changed,
    inserted,
    deleted,
    identical: changed === 0 && inserted === 0 && deleted === 0,
  };
}