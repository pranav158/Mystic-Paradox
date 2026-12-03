import { useEffect, useState, type CSSProperties, type MouseEvent } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { openUrl } from "@tauri-apps/plugin-opener";
import { BrandLogo } from "../../components/BrandLogo";
import { ArtBackdrop } from "../../components/ArtBackdrop";
import { ChevronRightIcon, ExternalIcon, InfoIcon, LinkIcon, ShieldIcon } from "../../components/icons";
import { useServices } from "../../services/ServicesContext";
import { buildName } from "../../lib/sessions";
import { useLegalViewer } from "../../components/LegalDocument";
import { PublicBuildCheck } from "../../components/PublicBuildCheck";
import { LEGAL } from "../../legal/legalMeta";
import { useBuildBadge } from "../../lib/buildKind";
// [2026-10-28] Credits an optional module must show here (src/upscaler/*Credit.tsx); none in a build without that folder.
import { OPTIONAL_CREDITS } from "../../lib/optionalCredits";

// [2026-10-15] The attribution notice that ADDITIONAL_TERMS.md (section 1) asks for in the Appropriate Legal Notices. The launcher is
// the project's own code, so it shows no upstream credit; the original authors' notices stay in the source and NOTICE.md.
const NOTICE_URL = "https://github.com/pranav158/Mystic-Paradox/blob/main/NOTICE.md";

const LINKS = [
  { href: "https://github.com/pranav158/Mystic-Paradox", label: "Mystic Paradox source code", sub: "GitHub", icon: LinkIcon },
  { href: "https://github.com/pranav158/Mystic-Paradox?tab=AGPL-3.0-1-ov-file", label: "AGPL-3.0 license", sub: "Your rights to this software", icon: ShieldIcon },
];

function at(index: number): CSSProperties {
  return { "--i": index } as CSSProperties;
}

function openExternal(event: MouseEvent<HTMLAnchorElement>, href: string) {
  // Open in the system browser; fall back to the anchor if the opener is unavailable.
  event.preventDefault();
  openUrl(href).catch(() => window.open(href, "_blank", "noopener"));
}

export function AboutTab() {
  const [version, setVersion] = useState("");
  const { supportedChangelist } = useServices();
  const legal = useLegalViewer();
  // [2026-10-16] An unofficial or development build says so here too (a courtesy label; none on the official build).
  const buildBadge = useBuildBadge();

  useEffect(() => {
    getVersion().then(setVersion).catch(() => {});
  }, []);

  return (
    <div className="subpage">
      <ArtBackdrop motes={false} depth={6} />
      <div className="subpage-inner">
        <header className="page-head reveal" style={at(0)}>
          <p className="eyebrow">The launcher</p>
          <h1 className="page-title">About</h1>
          <p className="page-desc">Project information, versions and source links.</p>
        </header>

        <section className="glass glow card reveal" style={at(1)}>
          <div className="about-hero">
            <div className="about-mark"><BrandLogo /></div>
            <div>
              <h2 className="about-title">Mystic Paradox</h2>
              <p className="section-desc">An unofficial community preservation project keeping the Shattered Isles alive after the storm.</p>
              <div className="game-tile-meta">
                <span className="chip accent">{version ? `Launcher v${version}` : "Launcher"}</span>
                {supportedChangelist && (
                  <span className="chip">Server build {buildName(supportedChangelist) ?? `CL ${supportedChangelist}`}</span>
                )}
              </div>
              {buildBadge && <p className="note about-build-kind" title={buildBadge.title}>{buildBadge.about}</p>}
            </div>
          </div>
        </section>

        {/* [2026-10-16] One list for every link: the source and licence open in the browser, the Terms of Use and the
            Privacy Policy in the launcher (the chevron says so). */}
        <section className="glass card reveal" style={at(2)} aria-label="Links">
          <div className="section">
            <div className="link-list">
              {LINKS.map(({ href, label, sub, icon: Icon }) => (
                <a key={href} className="link-row" href={href} target="_blank" rel="noopener noreferrer" onClick={(event) => openExternal(event, href)}>
                  <Icon />
                  <span className="grow">
                    {label}
                    <span className="sub">{sub}</span>
                  </span>
                  <ExternalIcon />
                </a>
              ))}
              <button type="button" className="link-row" onClick={() => legal.open("terms")}>
                <ShieldIcon />
                <span className="grow">
                  Terms of Use
                  <span className="sub">Version {LEGAL.termsVersion}</span>
                </span>
                <ChevronRightIcon />
              </button>
              <button type="button" className="link-row" onClick={() => legal.open("privacy")}>
                <ShieldIcon />
                <span className="grow">
                  Privacy Policy
                  <span className="sub">Version {LEGAL.privacyVersion}</span>
                </span>
                <ChevronRightIcon />
              </button>
            </div>
          </div>
        </section>

        {/* [2026-10-15] This build compared with the public repository's release builds. */}
        <section className="glass card reveal" style={at(3)} aria-label="Check this build">
          <PublicBuildCheck />
        </section>

        {/* [2026-10-16] The licence and disclaimer under a section title, as every other card has one. */}
        <section className="glass card reveal" style={at(4)} aria-label="Licence and disclaimer">
          <div className="section">
            <div className="section-head">
              <div className="section-icon"><InfoIcon /></div>
              <div className="min-w-0 about-legal">
                <h2 className="section-title">Licence and disclaimer</h2>
                <p className="section-desc">
                  Mystic Paradox is free software under the GNU Affero General Public License, version 3 (AGPL-3.0). It comes
                  with no warranty. If you run a changed version for other people over a network, the licence requires you to
                  offer them its source.
                </p>
                <p className="section-desc">
                  Mystic Paradox&apos;s Dauntless 1.12.0 and 1.14.7 ports and related modifications were developed by MysticFox /
                  Pranav Karande. See{" "}
                  <a href={NOTICE_URL} target="_blank" rel="noopener noreferrer" onClick={(event) => openExternal(event, NOTICE_URL)}>
                    NOTICE.md
                  </a>{" "}
                  for contribution and provenance information.
                </p>
                <p className="section-desc">
                  Mystic Paradox is not affiliated with, endorsed by or supported by the owners of Dauntless.
                </p>
                <p className="note">Copyright (C) 2026 MysticFox / Pranav Karande</p>
              </div>
            </div>
          </div>
        </section>

        {OPTIONAL_CREDITS.map((Credit, index) => <Credit key={index} style={at(5 + index)} />)}

        {legal.dialog}
      </div>
    </div>
  );
}
