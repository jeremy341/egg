"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { MoveProjectControl } from "@/components/move-project";
import { Button } from "@/components/ui/button";

export type OrgProjectView = { id: string; name: string; ownerId: string; ownerName: string };

/**
 * The organization's projects, for its owners and admins. Moving a project out is also how an
 * admin frees someone who still owns projects here, since they cannot be removed until then.
 */
export function OrgProjects({ projects, myId }: { projects: OrgProjectView[]; myId: string }) {
  const router = useRouter();
  const [openId, setOpenId] = useState<string | null>(null);

  return (
    <section aria-labelledby="org-projects" className="space-y-3">
      <h2 id="org-projects" className="text-title-2">Projects</h2>
      {projects.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No projects yet. A project’s owner can move it here from the project’s settings.
        </p>
      ) : (
        <ul className="divide-y rounded-lg shadow-border-small">
          {projects.map((p) => {
            const open = openId === p.id;
            return (
              <li key={p.id} className="space-y-4 p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="break-words font-medium">{p.name}</div>
                    <div className="truncate text-sm text-muted-foreground">
                      Owned by {p.ownerId === myId ? "you" : p.ownerName}
                    </div>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    aria-expanded={open}
                    aria-controls={open ? `move-${p.id}` : undefined}
                    onClick={() => setOpenId(open ? null : p.id)}
                  >
                    {open ? "Close" : "Move"}
                    <span className="sr-only"> {p.name}</span>
                  </Button>
                </div>
                {open ? (
                  <div id={`move-${p.id}`} className="text-sm">
                    <MoveProjectControl
                      projectId={p.id}
                      projectName={p.name}
                      onMoved={() => {
                        setOpenId(null);
                        router.refresh();
                      }}
                    />
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
