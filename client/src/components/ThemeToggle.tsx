import { useEffect, useState } from "react";
import { Monitor, Moon, Sun, type LucideIcon } from "lucide-react";
import { getStoredTheme, setTheme, THEME_CHANGED_EVENT, type Theme } from "@/lib/theme";
import { useT } from "@/lib/i18n";

const OPTIONS: Theme[] = ["light", "dark", "system"];
const ICONS: Record<Theme, LucideIcon> = { light: Sun, dark: Moon, system: Monitor };

// Light / Dark / System segmented control. The active segment uses the brand
// coral; the others recede. Persists the choice and applies it immediately.
// compact (the top bar): below lg (1024px) each segment is an icon, keeping
// its name as the accessible label and tooltip.
export default function ThemeToggle({ compact = false }: { compact?: boolean }) {
  const t = useT();
  const [theme, setThemeState] = useState<Theme>("system");

  useEffect(() => {
    setThemeState(getStoredTheme());
    const syncTheme = (event: Event) => {
      const selected = event instanceof CustomEvent ? event.detail : getStoredTheme();
      if (selected === "light" || selected === "dark" || selected === "system") {
        setThemeState(selected);
      }
    };
    window.addEventListener(THEME_CHANGED_EVENT, syncTheme);
    window.addEventListener("storage", syncTheme);
    return () => {
      window.removeEventListener(THEME_CHANGED_EVENT, syncTheme);
      window.removeEventListener("storage", syncTheme);
    };
  }, []);

  function choose(t: Theme) {
    setTheme(t);
    setThemeState(t);
  }

  return (
    <div role="radiogroup" aria-label="Theme" className="inline-flex rounded-lg border border-border p-0.5 text-sm">
      {OPTIONS.map((opt) => {
        const active = theme === opt;
        const label = t(`theme.${opt}`);
        const Icon = ICONS[opt];
        return (
          <button
            key={opt}
            role="radio"
            aria-checked={active}
            aria-label={compact ? label : undefined}
            title={compact ? label : undefined}
            onClick={() => choose(opt)}
            className={
              "rounded-md py-1 transition-colors " +
              (compact ? "px-2 lg:px-3 " : "px-3 ") +
              (active ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground")
            }
          >
            {compact ? (
              <>
                <Icon className="h-4 w-4 lg:hidden" aria-hidden />
                <span className="hidden lg:inline">{label}</span>
              </>
            ) : label}
          </button>
        );
      })}
    </div>
  );
}
