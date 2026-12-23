import { NextResponse } from "next/server";
import { publishWorkflow } from "@/server/builds/workflow-publish";
import { authed, handle } from "@/server/http";
import { enforceRateLimit } from "@/server/rate-limit";

type Ctx = { params: Promise<{ id: string }> };

/** Results never include the installation token or workflow contents. */
export const POST = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  const { id } = await params;
  enforceRateLimit("workflowPublish", user.id);
  const result = await publishWorkflow(user.id, id);
  return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
});
