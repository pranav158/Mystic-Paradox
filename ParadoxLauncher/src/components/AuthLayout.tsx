import type { ReactNode } from "react";
import { ArtBackdrop } from "./ArtBackdrop";
import { BrandLogo } from "./BrandLogo";
import { NoticeBanner, NoticeTags } from "./NoticeBanner";

/** [2026-10-23] The art fills the window and fades into the page on the right, where the card floats; the brand sits on the art at
 *  the bottom left. On narrow windows the art stays behind a centred card. */
export function AuthLayout({ children, banner }: { children: ReactNode; banner?: ReactNode }) {
  return (
    <div className="auth">
      <ArtBackdrop depth={14} />
      <div className="auth-brand">
        <div className="auth-brand-row">
          <div className="auth-brand-mark"><BrandLogo /></div>
          <div>
            <p className="auth-brand-name">Mystic Paradox</p>
            <p className="auth-brand-sub">Dauntless Server</p>
          </div>
        </div>
        <p className="auth-brand-tag">A community preservation of Dauntless. The Shattered Isles are waiting, Slayer.</p>
      </div>
      <div className="auth-panel">
        {banner}
        {children}
      </div>
    </div>
  );
}

interface AuthCardProps {
  title: string;
  /** [2026-10-23] The Sign in / Create account switch, above the title. */
  tabs?: ReactNode;
  subtitle?: ReactNode;
  icon?: ReactNode;
  children: ReactNode;
  className?: string;
}

export function AuthCard({ title, tabs, subtitle, icon, children, className }: AuthCardProps) {
  return (
    <div className={`glass glass-strong auth-card${className ? ` ${className}` : ""}`}>
      {/* [2026-10-15] The launcher notices: the sticky banner above the form, the tags in the header above the title. */}
      <NoticeBanner className="auth-notices" />
      {tabs}
      {icon}
      <header className="auth-head">
        <NoticeTags className="auth-tags" />
        <h1 className="auth-title">{title}</h1>
        {subtitle && <p className="auth-sub">{subtitle}</p>}
      </header>
      {children}
    </div>
  );
}
