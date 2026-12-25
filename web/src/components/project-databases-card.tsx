"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { api } from "@/components/api";
import { Card } from "@/components/settings-ui";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { DatabaseView } from "@/server/databases";

/** The databases that hand this app a connection variable, and a way to add one. */
export function ProjectDatabasesCard({ projectId }: { projectId: string }) {
  const [databases, setDatabases] = useState<DatabaseView[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api<{ databases: DatabaseView[] }>(`/api/databases?projectId=${encodeURIComponent(projectId)}`)
      .then((r) => { if (live) setDatabases(r.databases); })
      .catch((e) => { if (live) setError(e instanceof Error ? e.message : "The databases could not be loaded."); });
    return () => { live = false; };
  }, [projectId]);

  return (
    <Card
      id="databases-heading"
      title="Databases"
      description="A Postgres or Redis database on the same server. Its connection URL is added to production deploys for you."
      docsHref="/docs/databases"
      docsTopic="databases"
      footer={
        <>
          <span />
          <Link href={`/databases?project=${encodeURIComponent(projectId)}`} className={cn(buttonVariants({ variant: "outline" }))}>
            Add a database
          </Link>
        </>
      }
    >
      {error ? (
        <p role="alert" className="text-label text-destructive">{error}</p>
      ) : databases === null ? (
        <p className="text-label text-muted-foreground">Loading…</p>
      ) : databases.length === 0 ? (
        <p className="text-muted-foreground">No database connected.</p>
      ) : (
        <ul className="space-y-2">
          {databases.map((d) => (
            <li key={d.id} className="flex flex-wrap items-center justify-between gap-2">
              <Link href={`/databases/${d.id}`} className="link font-medium">{d.name}</Link>
              <span className="text-label text-muted-foreground">
                <span className="font-mono">{d.envName}</span> · {d.state === "running" ? "running" : d.state}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
