import type { ReactNode } from "react";
import { ArrowRightIcon } from "@phosphor-icons/react/dist/ssr";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { HeadingAnchor } from "@/app/(docs)/docs/_components/heading-anchor";
import { H2_CLASS, H3_CLASS, PROSE_TEXT } from "@/app/(docs)/docs/_components/prose";

/*
 * The pieces of the Security page that the docs components do not already cover. Text, inline code, lists,
 * tables, sub-headings and links come straight from the docs' prose.tsx; the surfaces are the app's Card,
 * Badge and Alert. Server components only: the one client piece is the section list (sec-nav.tsx).
 *
 * Heading levels: one h1 (the page), one h2 for each section, h3 for sub-headings and card titles.
 */

/**
 * One section of the page: a group label with its place in the order, the heading (h2) with the docs' link
 * anchor, the opening paragraph (`lede`, moved up under the heading, nothing added) and the content.
 */
export function SecSection({
  id,
  index,
  total,
  group,
  title,
  lede,
  children,
}: {
  id: string;
  index: number;
  total: number;
  group?: string;
  title: string;
  lede?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="mt-16 scroll-mt-32 first:mt-0 max-sm:mt-12">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {group ? <Badge variant="outline">{group}</Badge> : null}
        <p className="text-[13px] leading-5 text-subtle-foreground tabular-nums">
          Section {index} of {total}
        </p>
      </div>
      <div className="group relative mt-3 flex items-center gap-2 lg:block">
        <h2 id={`${id}-title`} className={H2_CLASS}>
          {title}
        </h2>
        <HeadingAnchor id={id} title={title} />
      </div>
      {lede ? <p className={cn("mt-4 max-w-[40em] text-left", PROSE_TEXT)}>{lede}</p> : null}
      <div className="mt-6 [&>:first-child]:mt-0">{children}</div>
    </section>
  );
}

/** A grid of cards: one column, or two from 640px. */
export function Cards({ children, single }: { children: ReactNode; single?: boolean }) {
  return <div className={cn("mt-6 grid gap-4", !single && "sm:grid-cols-2")}>{children}</div>;
}

/**
 * A card with a title (h3), an optional icon and badge, and its text. `wide` spans both columns of a
 * two-column grid.
 */
export function InfoCard({
  title,
  icon,
  badge,
  wide,
  children,
}: {
  title: ReactNode;
  icon?: ReactNode;
  badge?: ReactNode;
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <Card className={cn("min-w-0 gap-3 [--card-spacing:--spacing(5)]", wide && "sm:col-span-2")}>
      <CardHeader>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          {icon ? (
            <span
              aria-hidden="true"
              className="flex size-8 shrink-0 items-center justify-center rounded-md bg-[var(--ds-gray-100)] text-foreground shadow-[inset_0_0_0_1px_var(--ds-gray-alpha-200)] [&>svg]:size-4"
            >
              {icon}
            </span>
          ) : null}
          <CardTitle className="min-w-0 flex-1">
            <h3 className={H3_CLASS}>{title}</h3>
          </CardTitle>
          {badge}
        </div>
      </CardHeader>
      <CardContent className={cn("max-w-[44em] text-left [&>:first-child]:mt-0", PROSE_TEXT, "[&>p+p]:mt-4")}>
        {children}
      </CardContent>
    </Card>
  );
}

/**
 * One of the three switches. The state is said in words ("Off by default") in a badge with a mark, so it
 * does not rest on colour.
 */
export function SwitchCard({ name, state, children }: { name: string; state: string; children: ReactNode }) {
  return (
    <InfoCard
      title={name}
      badge={
        <Badge variant="outline" className="h-6 px-2.5 text-[13px]">
          {state}
        </Badge>
      }
    >
      {children}
    </InfoCard>
  );
}

export type Brief = { text: ReactNode; href: string; section: string };

/** The page in eight sentences: eight numbered cards, each linking to the section that explains it. */
export function ShortGrid({ items }: { items: readonly Brief[] }) {
  return (
    <ol className="grid gap-4 sm:grid-cols-2">
      {items.map((item, i) => (
        <li key={item.href} className="flex">
          <Card className="card-interactive row-focus relative w-full min-w-0 gap-3 [--card-spacing:--spacing(5)]">
            <CardHeader>
              <p aria-hidden="true" className="text-[13px] leading-5 font-medium text-subtle-foreground tabular-nums">
                {String(i + 1).padStart(2, "0")}
              </p>
            </CardHeader>
            <CardContent className="flex flex-1 flex-col gap-4">
              <p className={cn("text-left", PROSE_TEXT)}>{item.text}</p>
              <a
                href={item.href}
                className="mt-auto inline-flex items-center gap-1.5 text-[15px] leading-6 font-medium text-foreground after:absolute after:inset-0 after:content-['']"
              >
                {item.section}
                <ArrowRightIcon aria-hidden="true" className="size-4" weight="bold" />
              </a>
            </CardContent>
          </Card>
        </li>
      ))}
    </ol>
  );
}
