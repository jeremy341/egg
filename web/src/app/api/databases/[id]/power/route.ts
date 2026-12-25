import { z } from "zod";
import { readJsonLimited } from "@/server/body-limit";
import { startDatabase, stopDatabase } from "@/server/databases";
import { authed, handle, ok } from "@/server/http";
import { enforceRateLimit } from "@/server/rate-limit";

type Ctx = { params: Promise<{ id: string }> };
const input = z.object({ action: z.enum(["start", "stop"]) }).strict();

/** Start or stop a database. A stopped database only runs again through Start. */
export const POST = handle<Ctx>(async (req, { params }) => {
  const user = await authed();
  enforceRateLimit("sshSession", user.id);
  const { id } = await params;
  const { action } = input.parse(await readJsonLimited(req, { fallback: {} }));
  return ok({ database: await (action === "start" ? startDatabase : stopDatabase)(user.id, id) });
});
