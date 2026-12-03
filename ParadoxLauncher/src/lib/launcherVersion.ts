import { useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";

/** The community Discord server (the sidebar's Discord link). */
export const DISCORD_INVITE = "https://discord.gg/e3HuAZGdU3";

/** The launcher's own version (null until read). */
export function useLauncherVersion(): string | null {
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    getVersion().then(setVersion).catch(() => {});
  }, []);
  return version;
}
