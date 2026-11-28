/**
 * One place that turns a backend rewrite state into what the operator reads.
 *
 * The backend distinguishes six outcomes but the panel used to collapse them into three chips, so
 * "部分未覆盖" and "缺元数据" both showed as "已阻断" and the operator could not tell a rule gap
 * from a missing catalog snapshot. The mapping below is the single source of truth for the label,
 * the colour class and the one-line reason, so the badge and the detail table can never disagree.
 *
 * `blocked` is deliberately separate from the colour: it answers "may this be published?" and is
 * consumed by the deploy button, never re-derived from the label text.
 */
export interface StatusView {
  label: string;
  cls: string;
  /** Short reason shown next to the badge; empty when nothing needs explaining. */
  hint: string;
  /** Whether a deployment plan may be built from this revision. */
  publishable: boolean;
  /** Highest severity first; used to pick the hint when several apply. */
  severity: "none" | "warn" | "risk";
}

interface Evidence {
  status?: string;
  analysisStatus?: string;
  notes?: string[];
  diagnostics?: { code: string; message: string }[];
}

/** Order matters: the most specific state wins over the generic ones. */
const TABLE: Record<string, Omit<StatusView, "hint">> = {
  /**
   * 改写完成：候选通过目标语法、无诊断、无残留标记、无规则风险。这是唯一"等价"档：
   * 后端只在这些证据全部干净时给出，不再是按对象类型给的保守默认标签。
   */
  SUPPORTED: {
    label: "改写完成",
    cls: "",
    publishable: true,
    severity: "none",
  },
  REWRITE_COMPATIBLE: {
    label: "候选已生成",
    cls: "",
    publishable: true,
    severity: "none",
  },
  REVIEW_REQUIRED: {
    label: "待复核",
    cls: "warn",
    publishable: true,
    severity: "warn",
  },
  NEED_REVIEW: {
    label: "待复核",
    cls: "warn",
    publishable: true,
    severity: "warn",
  },
  MANUAL_REVIEW: {
    label: "需人工复核",
    cls: "warn",
    // The single-object channel only deploys NEED_REVIEW / REVIEW_REQUIRED. An analysed candidate
    // is still MANUAL_REVIEW until the operator saves a revision, so publishing must stay closed
    // here — otherwise the plan is built and the backend rejects it with DDL_VALIDATION_FAILED.
    publishable: false,
    severity: "warn",
  },
  PARTIAL_REWRITE: {
    label: "部分未覆盖",
    cls: "risk",
    publishable: false,
    severity: "risk",
  },
  NEEDS_METADATA: {
    label: "缺元数据",
    cls: "risk",
    publishable: false,
    severity: "risk",
  },
  TARGET_PARSE_FAILED: {
    label: "目标语法未通过",
    cls: "risk",
    publishable: false,
    severity: "risk",
  },
  PARSE_ERROR: {
    label: "源语法未通过",
    cls: "risk",
    publishable: false,
    severity: "risk",
  },
  UNSUPPORTED: {
    label: "不支持",
    cls: "risk",
    publishable: false,
    severity: "risk",
  },
  QUERY_REVIEW_REQUIRED: {
    label: "查询待复核",
    cls: "warn",
    publishable: true,
    severity: "warn",
  },
};

/**
 * Resolves the visible state from two independent facts.
 *
 * `status` is the stored revision state and decides *publishability* — the backend accepts exactly
 * NEED_REVIEW / REVIEW_REQUIRED on the single-object channel, so nothing here may widen that.
 * `analysisStatus` is the engine verdict and decides *the label*, because "不支持" alone hides
 * whether the cause was a missing index snapshot (NEEDS_METADATA, fixable) or an unmodelled
 * construct (UNSUPPORTED, needs new rules).
 *
 * The engine verdict only replaces the label when it carries a reason. If the stored state says
 * nothing executable was produced, a happy engine verdict must not repaint the badge green.
 */
const DEPLOYABLE = new Set(["NEED_REVIEW", "REVIEW_REQUIRED"]);
const EXPLAINS_BLOCK = new Set([
  "NEEDS_METADATA",
  "TARGET_PARSE_FAILED",
  "PARSE_ERROR",
  "PARTIAL_REWRITE",
]);

export function statusView(evidence?: Evidence | null): StatusView {
  if (!evidence)
    return { label: "未分析", cls: "neutral", hint: "", publishable: false, severity: "none" };
  const stored = (evidence.status ?? "").toUpperCase();
  const engine = (evidence.analysisStatus ?? "").toUpperCase();
  const storedView = TABLE[stored];
  const engineView = TABLE[engine];
  const blocked = stored === "UNSUPPORTED";
  // A blocked result may only be relabelled by a verdict that *explains* the block. Letting a
  // "compatible" verdict repaint it would claim a candidate that does not exist.
  const labelView = blocked
    ? (EXPLAINS_BLOCK.has(engine) ? engineView : storedView)
    : (engineView ?? storedView);

  if (!labelView)
    return {
      label: engine || stored || "未知状态",
      cls: "neutral",
      hint: "",
      publishable: false,
      severity: "none",
    };

  // The first diagnostic is the engine's own explanation of why it stopped; notes carry the
  // review reasons for candidates that were produced. Diagnostics outrank notes because a blocked
  // result has no notes worth showing.
  const diagnostic = evidence.diagnostics?.[0];
  const note = evidence.notes?.[0];
  const code = diagnostic?.code ? `${diagnostic.code} · ` : "";
  const hint = diagnostic?.message ? code + diagnostic.message : (note ?? "");
  const publishable = !blocked && DEPLOYABLE.has(stored) && labelView.publishable;
  return { ...labelView, hint, publishable };
}

/**
 * True only when the engine produced no candidate text at all. `PARTIAL_REWRITE` and
 * `NEEDS_METADATA` are severity risk for publishing purposes but still carry usable SQL, so they
 * must never be treated as empty — hiding them would throw away the operator's starting point.
 */
const NO_CANDIDATE = new Set(["UNSUPPORTED", "PARSE_ERROR", "TARGET_PARSE_FAILED"]);
export function isEmptyCandidate(evidence?: Evidence | null): boolean {
  const key = (evidence?.analysisStatus ?? evidence?.status ?? "").toUpperCase();
  return NO_CANDIDATE.has(key);
}