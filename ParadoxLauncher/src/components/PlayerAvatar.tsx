import { useState } from "react";

/** [2026-10-23] Only Discord's image host is loaded (the CSP allows no other); anything else shows the initial. */
export function isDiscordAvatarUrl(url: string | null | undefined): url is string {
  return typeof url === "string" && url.startsWith("https://cdn.discordapp.com/");
}

/**
 * [2026-10-23] A player's Discord picture (an animated one plays as the GIF Discord serves), or the first letter of their name when
 * they have none or it does not load. Decorative: the name is always written beside it.
 */
export function PlayerAvatar({ name, url, className }: { name: string; url?: string | null; className?: string }) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const classes = `avatar${className ? ` ${className}` : ""}`;
  if (isDiscordAvatarUrl(url) && failedUrl !== url) {
    return <img className={`${classes} avatar-image`} src={url} alt="" draggable={false} onError={() => setFailedUrl(url)} />;
  }
  return <span className={classes} aria-hidden="true">{(name.trim().slice(0, 1) || "?").toUpperCase()}</span>;
}
