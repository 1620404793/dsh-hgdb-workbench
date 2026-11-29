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
import datasyncCss from "./datasync/datasync.css";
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
// `.dsx` is the same kind of boundary for the 「同步」tab (瀚高同步技术专家). Its
// stylesheet (datasync/datasync.css) is appended unscoped below; every selector
// in it starts with `.dsx`, and the workbench's generic button/input/table rules
// stop at that container. `.syncscope-panel` remains for the original vendor panel.
export const styles = `@scope (.hgdb) to (.sy-proto, .syncscope-panel, .dsx) {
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
${datasyncCss}
${TASK_MENU_CSS}
${CDC_READINESS_CSS}`;