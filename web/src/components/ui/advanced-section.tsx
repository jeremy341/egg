"use client";

import { useState } from "react";
import { CaretRightIcon } from "@phosphor-icons/react";
import { cn } from "@/lib/utils";

/**
 * Settings most people never change, folded away. The fields stay mounted while
 * closed, so their values survive. It opens by itself when `forceOpen` is set,
 * which callers use so a validation error is never hidden.
 */
export function AdvancedSection({
  title = "Advanced",
  summary,
  forceOpen = false,
  className,
  children,
}: {
  title?: string;
  /** One line under the title saying what is inside. */
  summary?: React.ReactNode;
  forceOpen?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className={cn("group rounded-lg bg-card shadow-border-small", className)}
      open={open || forceOpen}
      onToggle={(e) => {
        if (!forceOpen) setOpen(e.currentTarget.open);
      }}
    >
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-3 rounded-lg px-4 py-3 [&::-webkit-details-marker]:hidden">
        <CaretRightIcon
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90 motion-reduce:transition-none"
        />
        <span className="min-w-0">
          <span className="block font-medium tracking-[-0.02em]">{title}</span>
          {summary ? <span className="block text-label text-muted-foreground">{summary}</span> : null}
        </span>
      </summary>
      <div className="border-t p-4">{children}</div>
    </details>
  );
}
