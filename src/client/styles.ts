import prototypeCss from "./prototype.css";
import workspaceCss from "./workspace.css";
import inspectionCss from "./inspection.css";
import patrolCss from "./patrol.css";
import settingsCss from "./settings.css";
import rewriteCss from "./rewrite.css";
import syncCss from "./sync.css";
import datasourceCss from "./datasource.css";
import frameCss from "./frame.css";
import agentRowCss from "./agent-row.css";
import taskBulkCss from "./task-bulk.css";
import brandIconsCss from "./brand-icons.css";
import keyframesCss from "./keyframes.css";
import brandFontsCss from "./brand-fonts.css";
import { CDC_READINESS_CSS, TASK_MENU_CSS } from "./taskMenuCss.ts";
// Keep the supplied visual language while isolating it from the real DSH shell.
// frame.css is last so the V6.2 shell (sidebar/topbar/underline tabs) wins over
// the legacy pill-style .head/.tabs rules while business tab styles stay intact.
//
// @keyframes are concatenated OUTSIDE the @scope block on purpose: Chrome does
// not register keyframes nested inside @scope as global names, so an animation
// declared in the scoped sheet silently never runs. Keeping them outside makes
// the names resolvable from the scoped rules above while the rules themselves
// stay scoped.
//
// `to (.sy-proto)` is the outer boundary for the ported sync prototype. That
// prototype ships its own complete design system and reuses common names
// (.card/.btn/.chip/.tabs/.step/.fc/.mode/.metric...). Without a boundary the
// workbench rules leak into it: its underline tabs become 8px rounded buttons,
// its pill filters grow padding, its step rail loses the blue highlight, and its
// cards inherit an 11px font. Scoping stops at that container so the prototype
// renders exactly as the standalone HTML does.
//
// `.syncscope-panel` is the same kind of boundary for the embedded 瀚高同步技术专家
// panel (「同步」tab): it ships its own complete stylesheet scoped to that class, so
// the workbench's generic button/input/table rules must not reach inside it.
export const styles = `@scope (.hgdb) to (.sy-proto, .syncscope-panel) {
${prototypeCss.replaceAll(":root", ":scope").replace(/\bbody\s*\{/g, ":scope {")}
${workspaceCss}
${inspectionCss}
${patrolCss}
${settingsCss}
${rewriteCss}
${syncCss}
${datasourceCss}
${frameCss}
${agentRowCss}
${taskBulkCss}
${brandIconsCss}
}
${keyframesCss}
${brandFontsCss}
${TASK_MENU_CSS}
${CDC_READINESS_CSS}`;