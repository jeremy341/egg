import { NextResponse } from "next/server";
import { checkGithubConnection } from "@/server/builds/connection-check";
import { config } from "@/server/config";
import { authed, handle } from "@/server/http";
import { enforceRateLimit } from "@/server/rate-limit";

type Ctx = { params: Promise<{ id: string }> };

/** Results never include the installation token, credentials, or workflow contents. */
export const POST = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  const { id } = await params;
  enforceRateLimit("githubCheck", user.id);
  const report = await checkGithubConnection(user.id, id, { eggUrl: config().APP_URL });
  return NextResponse.json(report, { headers: { "Cache-Control": "no-store" } });
});
