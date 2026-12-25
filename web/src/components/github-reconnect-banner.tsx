import { Alert } from "@/components/ui/alert";
import { getCurrentUser } from "@/server/auth/current";
import { projectsAwaitingGithubReconnect } from "@/server/github/access";

/** Pushes to these projects are refused until their owner connects GitHub again. */
export async function GithubReconnectBanner() {
  const user = await getCurrentUser();
  if (!user) return null;
  const projects = await projectsAwaitingGithubReconnect(user.id);
  if (projects.length === 0) return null;
  return (
    <Alert tone="warning" className="mb-4">
      <p className="font-medium">Connect GitHub again to deploy {projects.map((p) => p.name).join(", ")}</p>
      <p className="mt-0.5">
        Egg needs to check which repositories your GitHub account can access. Until then, pushes are not deployed.{" "}
        <a href="/api/github/connect" className="link">Connect GitHub again</a>
      </p>
    </Alert>
  );
}
