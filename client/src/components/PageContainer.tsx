import { type ReactNode } from "react";
import { cn } from "@/lib/utils";

// The page column: max-w-6xl, growing on wide windows (from 2xl, 1536px) to
// 96rem so a large display is not left mostly empty. The top bar (NavShell)
// and the Transactions toolbar use the same classes, so everything lines up.
const PAGE_WIDTH = "max-w-6xl 2xl:max-w-[96rem]";

// Shared page-width wrapper. Keeps content in a comfortable centered column on
// desktop instead of stretching edge-to-edge or sitting in an over-narrow ribbon.
// Mobile (unprefixed): full width with 16px gutters -- unchanged from before.
// Pages built around a form or a short list pass a narrower `width` (e.g.
// "max-w-2xl"), which then holds at every window size.
export default function PageContainer({
  width = PAGE_WIDTH,
  className,
  children,
}: {
  width?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn("mx-auto w-full px-4 sm:px-6", width, className)}>
      {children}
    </div>
  );
}
