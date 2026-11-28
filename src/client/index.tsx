import React from "react";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-client-ui-layout/client";
import type { MainPanelId } from "@deepseek-ai/dsh-client-ui-layout/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import { HgdbWorkspace } from "./HgdbWorkspace.tsx";

export const inject = ["slots", "layout"];
const PANEL_ID = "hgdb-workspace" as MainPanelId;
function DatabaseIcon({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      aria-hidden="true"
    >
      <ellipse cx="12" cy="5" rx="8" ry="3" />
      <path d="M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0" />
    </svg>
  );
}
/** Contributes exactly one sidebar entry and its main panel, without patching DSH. */
export function apply(ctx: Context): void {
  ctx.slots.inject("main", () =>
    ctx.slots.register({ name: "main", key: PANEL_ID }, HgdbWorkspace),
  );
  ctx.slots.inject("sidebar.panellist", () =>
    ctx.slots.register(
      {
        name: "sidebar.panellist",
        id: PANEL_ID,
        order: 20,
        label: "HGDB 工作台",
      },
      DatabaseIcon,
    ),
  );
}
