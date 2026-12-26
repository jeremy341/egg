"use client";

import { useState } from "react";
import { CaretRightIcon } from "@phosphor-icons/react";
import { Label } from "@/components/settings-ui";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";

export type ReferenceTarget = { id: string; name: string };

/**
 * Under the variable form: writes `${project:<id>}` for another app on the same server into the
 * value field. See server/project-references.ts for what a deploy does with it.
 */
export function ProjectReferenceHelp({
  native,
  targets,
  onInsert,
}: {
  /** Whether this project runs directly on the server. Containers cannot use a reference. */
  native: boolean;
  targets: ReferenceTarget[];
  onInsert: (token: string) => void;
}) {
  const [pick, setPick] = useState("");
  const chosen = targets.find((t) => t.id === pick);

  return (
    <details className="disclosure mt-2">
      <summary className="touch-target -mx-1 w-fit items-center gap-1.5 rounded-sm px-1 py-1.5 text-label font-medium max-sm:min-h-10">
        <CaretRightIcon aria-hidden="true" className="disclosure-caret size-4" />
        Connect to another app
      </summary>
      <div className="mt-3 space-y-3">
        {!native ? (
          <p className="text-sm text-muted-foreground">
            Only apps that run directly on the server can use another app&apos;s address. This one runs in a
            container, so a deploy with such a reference fails.
          </p>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              A value can hold the address of another of your apps on this server. A production deploy replaces the
              reference with that app&apos;s internal address, such as 127.0.0.1:3000, so type{" "}
              <code className="font-mono">http://</code> before it if you need a URL. Previews get an empty value.
            </p>
            <p className="text-sm text-muted-foreground">
              The other app must be running and have a production release, or the deploy fails. If its port changes,
              deploy this app again.
            </p>
            {targets.length === 0 ? (
              <p className="text-sm text-muted-foreground">You have no other apps on this server yet.</p>
            ) : (
              <div>
                <Label htmlFor="env-reference">App</Label>
                <div className="flex gap-2">
                  <NativeSelect id="env-reference" value={pick} onChange={(e) => setPick(e.target.value)}>
                    <option value="">Choose an app</option>
                    {targets.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </NativeSelect>
                  <Button type="button" variant="outline" disabled={!chosen} onClick={() => chosen && onInsert(`\${project:${chosen.id}}`)}>
                    Add to value
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </details>
  );
}
