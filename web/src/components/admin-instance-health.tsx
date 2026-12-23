import { instanceStatus, type InstanceStatusCheck } from "@/server/instance-status";
import { Card, CardContent, CardHeader } from "@/components/ui/card";

const STATUS_LABEL: Record<"warn" | "fail", string> = {
  fail: "Needs attention",
  warn: "Warning",
};

type AttentionCheck = InstanceStatusCheck & { status: "warn" | "fail" };

/** Compact server-rendered summary of the checks that need an administrator's attention. */
export async function AdminInstanceHealth() {
  const checks = await instanceStatus();
  const issues = checks
    .filter((check): check is AttentionCheck => check.status !== "ok")
    .sort((a, b) => (a.status === b.status ? 0 : a.status === "fail" ? -1 : 1));

  return (
    <Card size="sm" role="region" aria-labelledby="instance-health-heading">
      <CardHeader>
        <h2 id="instance-health-heading" className="font-heading text-base leading-snug font-medium">
          Instance health
        </h2>
      </CardHeader>
      <CardContent>
        {issues.length === 0 ? (
          <p className="text-sm text-muted-foreground">All checks pass</p>
        ) : (
          <ul className="divide-y">
            {issues.map((check) => (
              <li key={check.id} className="flex gap-3 py-3 first:pt-0 last:pb-0">
                <span
                  aria-hidden="true"
                  className={`mt-1.5 size-2 shrink-0 rounded-full ${check.status === "fail" ? "bg-[var(--status-error)]" : "bg-warning"}`}
                />
                <div className="min-w-0">
                  <span className="sr-only">{STATUS_LABEL[check.status]}: </span>
                  <p className="text-sm font-medium">{check.title}</p>
                  <p className="text-sm text-muted-foreground">{check.detail}</p>
                  {check.fix ? <p className="mt-1 text-caption text-muted-foreground">{check.fix}</p> : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
