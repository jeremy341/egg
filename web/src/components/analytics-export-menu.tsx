"use client";

import { DownloadSimpleIcon } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export type ExportTarget = {
  projectId: string;
  tab: "overview" | "speed" | "events" | "visitors";
  card: string;
};

// The server enforces the range and checks project ownership.
export function exportHref({ projectId, tab, card }: ExportTarget, format: "csv" | "json"): string {
  const q = new URLSearchParams({ tab, card, format });
  return `/api/projects/${encodeURIComponent(projectId)}/analytics/export?${q}`;
}

// Download links keep both formats keyboard accessible without client-side scripting.
export function ExportMenu({ target, label }: { target: ExportTarget; label: string }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button variant="outline" size="sm" aria-label={`Export ${label}`} className="shrink-0" />}
      >
        <DownloadSimpleIcon aria-hidden="true" />
        Export
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44">
        <DropdownMenuItem render={<a href={exportHref(target, "csv")} download />}>Download CSV</DropdownMenuItem>
        <DropdownMenuItem render={<a href={exportHref(target, "json")} download />}>Download JSON</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
