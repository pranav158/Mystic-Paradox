import logo from "../assets/mystic_full.png";

/** The Mystic Paradox logo on the brand surfaces. Decorative: the name is always written next to it. */
export function BrandLogo({ className }: { className?: string }) {
  return <img className={`brand-logo${className ? ` ${className}` : ""}`} src={logo} alt="" draggable={false} />;
}
