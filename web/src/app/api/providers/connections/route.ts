import { authed, handle, ok, readJson } from "@/server/http";
import { z } from "zod";
import { CONNECTABLE_PROVIDERS, createConnection, listConnections } from "@/server/providers/connections";

const body = z.object({ provider: z.enum(CONNECTABLE_PROVIDERS), label: z.string(), host: z.string(), accessToken: z.string(), scope: z.string().optional() });
export const GET = handle(async () => ok({ connections: await listConnections((await authed()).id) }));
export const POST = handle(async (req) => {
  const user = await authed();
  return ok({ connection: await createConnection(user.id, await readJson(req, body)) }, 201);
});
