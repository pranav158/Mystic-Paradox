import type { CSSProperties } from "react";

export type AuthTab = "signin" | "register";

/** [2026-10-23] The switch between Sign in and Create account at the top of the sign-in card. */
export function AuthTabs({ tab, onChange, disabled = false }: { tab: AuthTab; onChange: (tab: AuthTab) => void; disabled?: boolean }) {
  return (
    <div
      className="segmented auth-tabs"
      style={{ "--count": 2, "--index": tab === "signin" ? 0 : 1 } as CSSProperties}
      role="group"
      aria-label="Sign in or create an account"
    >
      <span className="segmented-thumb" aria-hidden="true" />
      <button type="button" aria-pressed={tab === "signin"} disabled={disabled} onClick={() => onChange("signin")}>Sign in</button>
      <button type="button" aria-pressed={tab === "register"} disabled={disabled} onClick={() => onChange("register")}>Create account</button>
    </div>
  );
}
