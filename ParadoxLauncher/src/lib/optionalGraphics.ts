import type { ComponentType } from "react";

// [2026-10-28] The Graphics page of an optional launcher module (src/upscaler/*Page.tsx), found the way optionalPanels.ts finds
// the Host realm panels. A build without that folder has none, and the DashboardShell then offers no Graphics tab at all.
export const GRAPHICS_PAGE: ComponentType | null =
  Object.values(import.meta.glob<{ default: ComponentType }>("../upscaler/*Page.tsx", { eager: true })).map((module) => module.default)[0] ?? null;
