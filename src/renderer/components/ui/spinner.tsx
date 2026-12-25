import { cn } from "@/lib/utils";
import type { ComponentProps } from "react";

type SpinnerProps = ComponentProps<"svg"> & {
  readonly label?: string;
};

/**
 * Compact accessible spinner (compact thin arc).
 */
function Spinner({ className, label = "Loading", ...props }: SpinnerProps) {
  return (
    <output
      aria-label={label}
      className={cn("inline-flex size-4 shrink-0 animate-spin items-center justify-center text-muted-foreground", className)}
    >
      <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" className="size-full" {...props}>
        <circle cx="8" cy="8" r="6" stroke="currentColor" strokeOpacity="0.2" strokeWidth="1.5" />
        <path d="M14 8a6 6 0 0 0-6-6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    </output>
  );
}

export { Spinner };
export type { SpinnerProps };
