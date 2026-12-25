import { readJsonLimited } from "@/server/body-limit";
import { createDatabase, listDatabases } from "@/server/databases";
import { authed, handle, ok } from "@/server/http";
import { enforceRateLimit } from "@/server/rate-limit";

/** One-click databases. Passwords are never returned. */
export const GET = handle(async (req) => {
  const user = await authed();
  const projectId = new URL(req.url).searchParams.get("projectId") ?? undefined;
  return ok({ databases: await listDatabases(user.id, { projectId }) });
});

export const POST = handle(async (req) => {
  const user = await authed();
  enforceRateLimit("sshSession", user.id);
  const body = await readJsonLimited(req, { fallback: {} });
  return ok({ database: await createDatabase(user.id, body) }, 201);
});
