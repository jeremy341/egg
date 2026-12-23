"use client";

import { useState, useSyncExternalStore } from "react";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { MegaphoneSimpleIcon, XIcon } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { markSeen, readSeen, subscribeSeen } from "@/components/whats-new-seen";
import { WHATS_NEW } from "@/lib/whats-new";

const newestId = WHATS_NEW[0].id;

function formatDate(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

/**
 * A top bar button that lists recent changes. It only ever opens when pressed, so it cannot
 * cover the setup tour. A dot marks entries this browser has not been shown.
 */
export function WhatsNew() {
  const [open, setOpen] = useState(false);
  // The server cannot know what the browser has seen, so it renders without the dot.
  const unseen = useSyncExternalStore(
    subscribeSeen,
    () => readSeen() !== newestId,
    () => false
  );

  function change(next: boolean) {
    setOpen(next);
    if (next) markSeen(newestId);
  }

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogPrimitive.Trigger
        render={
          <Button
            variant="ghost"
            size="icon"
            tooltip="What's new"
            aria-label={unseen ? "What's new (unread updates)" : "What's new"}
            className="relative"
          />
        }
      >
        <MegaphoneSimpleIcon aria-hidden="true" />
        {unseen ? (
          <span
            aria-hidden="true"
            data-unseen=""
            className="absolute top-1.5 right-1.5 size-2 rounded-full bg-brand forced-colors:bg-[Highlight]"
          />
        ) : null}
      </DialogPrimitive.Trigger>
      <DialogContent>
        <div className="flex items-start gap-3 border-b px-5 py-4">
          <div className="min-w-0 flex-1">
            <DialogTitle>What&apos;s new</DialogTitle>
            <DialogDescription>Recent changes to Egg.</DialogDescription>
          </div>
          <DialogClose
            render={<Button variant="ghost" size="icon" aria-label="Close" tooltip={false} />}
          >
            <XIcon aria-hidden="true" />
          </DialogClose>
        </div>
        {/* Focusable so the list can be scrolled from the keyboard. */}
        <div
          role="region"
          aria-label="Changes"
          tabIndex={0}
          className="min-h-0 overflow-y-auto overscroll-contain px-5 focus-visible:outline-offset-[-2px]"
        >
          <ol className="hairline-y">
            {WHATS_NEW.map((entry) => (
              <li key={entry.id} className="py-4">
                <h3 className="font-medium">{entry.title}</h3>
                <time dateTime={entry.date} className="text-label text-muted-foreground">
                  {formatDate(entry.date)}
                </time>
                <p className="mt-1 text-sm">{entry.body}</p>
              </li>
            ))}
          </ol>
        </div>
      </DialogContent>
    </Dialog>
  );
}
