import { useState, type ReactNode } from "react";
import { MoreHorizontal } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

export interface RowAction {
  // Visible text in the menu.
  label: string;
  // Accessible name; defaults to label. Kept specific ("Split Target") so a
  // screen reader hears which row the action is for.
  ariaLabel?: string;
  icon?: ReactNode;
  onSelect: () => void;
  destructive?: boolean;
  disabled?: boolean;
}

// The ⋯ overflow on a transaction row: the less frequent actions (Always
// categorize like this, Split, Convert to transfer…, Delete) live here so a
// row shows at most two or three small controls and the table never needs to
// scroll sideways.
export default function RowActionsMenu({ label, actions, className }: {
  label: string;
  actions: RowAction[];
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  if (actions.length === 0) return null;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon" className={cn("h-7 w-7 text-muted-foreground", className)}
          title="More actions" aria-label={label} onClick={(e) => e.stopPropagation()}>
          <MoreHorizontal className="w-3.5 h-3.5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-56 p-1" align="end">
        {actions.map((a) => (
          <button key={a.label} type="button" disabled={a.disabled}
            aria-label={a.ariaLabel ?? a.label}
            onClick={(e) => { e.stopPropagation(); setOpen(false); a.onSelect(); }}
            className={cn(
              "flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left text-sm hover:bg-muted disabled:opacity-50",
              a.destructive && "text-destructive",
            )}>
            {a.icon && <span className="shrink-0 text-muted-foreground [&>svg]:h-3.5 [&>svg]:w-3.5">{a.icon}</span>}
            {a.label}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  );
}
