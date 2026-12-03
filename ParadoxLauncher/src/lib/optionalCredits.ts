import type { ComponentType, CSSProperties } from "react";

// [2026-10-28] Credits an optional launcher module must show on About (src/upscaler/*Credit.tsx), found the way optionalPanels.ts
// finds its panels. A build without that folder has none, and About shows exactly what it showed before.
export const OPTIONAL_CREDITS: ComponentType<{ style: CSSProperties }>[] = Object.values(
  import.meta.glob<{ default: ComponentType<{ style: CSSProperties }> }>("../upscaler/*Credit.tsx", { eager: true }),
).map((module) => module.default);
