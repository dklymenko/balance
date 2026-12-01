import { useEffect, useState } from "react";

// Tracks a CSS media query, so a page can render only the variant that matches
// the viewport (CSS `hidden` keeps both variants in the DOM).
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(query).matches
      : false
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(query);
    const onChange = () => setMatches(mql.matches);
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

// Layout steps follow the window width only (never the device), at Tailwind's
// default breakpoints: below md (768px) the phone layout, below lg (1024px)
// the compact table, from xl (1280px) the Accounts rail.
export const PHONE_QUERY = "(max-width: 767px)";
export const COMPACT_QUERY = "(max-width: 1023px)";

// Phone layout: one card per transaction, edit sheet, report drill-in.
export function usePhoneLayout(): boolean {
  return useMediaQuery(PHONE_QUERY);
}

// Compact layout (below 1024px), which includes the phone layout.
export function useCompactLayout(): boolean {
  return useMediaQuery(COMPACT_QUERY);
}
