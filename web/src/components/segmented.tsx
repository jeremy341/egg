"use client";

import { IconTip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

type Option<T extends string> = {
  value: T;
  label: string;
  icon?: React.ReactNode;
  /** Hide the text and show only the icon. The label stays as the accessible name. */
  iconOnly?: boolean;
};

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  label,
  className,
}: {
  options: Option<T>[];
  value: T | undefined;
  onChange: (value: T) => void;
  label: string;
  className?: string;
}) {
  // When the options do not fit (narrow phone, larger text) whole options wrap, never the words in a label.
  return (
    <div
      role="group"
      aria-label={label}
      className={cn(
        "inline-flex max-w-full shrink-0 flex-wrap items-center gap-0.5 shadow-border-base rounded-md bg-background p-0.5",
        className
      )}
    >
      {options.map((option) => {
        const active = option.value === value;
        const control = (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            aria-label={option.iconOnly ? option.label : undefined}
            onClick={() => onChange(option.value)}
            className={cn(
              // Inset focus ring: the global ring would be clipped by the frame.
              "touch-target inline-flex h-7 items-center whitespace-nowrap transition-colors duration-(--dur-fast) ease-snappy justify-center gap-1.5 rounded-[4px] px-2 text-[13px] font-medium tracking-[-0.02em] focus-visible:outline-offset-[-2px] max-sm:h-10 max-sm:min-w-10 [&_svg]:size-4",
              active
                ? "bg-[var(--ds-gray-200)] text-foreground"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            {option.icon}
            {option.iconOnly ? null : option.label}
          </button>
        )
        return option.iconOnly ? (
          <IconTip key={option.value} label={option.label}>
            {control}
          </IconTip>
        ) : (
          control
        );
      })}
    </div>
  );
}
