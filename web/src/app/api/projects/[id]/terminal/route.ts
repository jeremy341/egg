import { readJsonLimited } from "@/server/body-limit";
import { z } from "zod";
import { authed, handle, ok } from "@/server/http";
import { requireProjectFeature } from "@/server/permission-guards";
import { getProjectForUser } from "@/server/projects";
import { enforceRateLimit } from "@/server/rate-limit";
import { terminals, TERMINAL_LIMITS } from "@/server/terminal";

type Ctx = { params: Promise<{ id: string }> };

const sizeInput = z
  .object({
    cols: z.number().int().min(TERMINAL_LIMITS.minCols).max(TERMINAL_LIMITS.maxCols).default(80),
    rows: z.number().int().min(TERMINAL_LIMITS.minRows).max(TERMINAL_LIMITS.maxRows).default(24),
  })
  .default({ cols: 80, rows: 24 });

/** A disabled terminal is rejected before any SSH work. */
export const POST = handle<Ctx>(async (req, { params }) => {
  const user = await authed();
  const { id } = await params;
  await requireProjectFeature(user.id, id, "terminal");
  // Opening connects to the user's container, so it shares the small slow-call budget with the other SSH reads.
  enforceRateLimit("sshCall", user.id);
  const raw = await readJsonLimited(req, { fallback: undefined });
  const size = sizeInput.parse(raw);
  const session = await terminals().open(user.id, id, size);
  return ok(session, 201);
});

/** The signed-in user's open terminals for this project, oldest first, so the page can offer Resume. */
export const GET = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  const { id } = await params;
  await getProjectForUser(user.id, id);
  return ok({ sessions: terminals().list(user.id, id) });
});
