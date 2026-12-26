import { z } from "zod";
import { authed, handle, ok, readJson } from "@/server/http";
import { claimDomain, listDomains } from "@/server/org-sso";

type Ctx = { params: Promise<{ id: string }> };

/** Claimed email domains and their TXT records. Administrators only. */
export const GET = handle<Ctx>(async (_req, { params }) => {
  const user = await authed();
  const { id } = await params;
  return ok({ domains: await listDomains(user.id, id) });
});

/** Start claiming a domain. Publish the TXT record shown, then call the check route. */
export const POST = handle<Ctx>(async (req, { params }) => {
  const user = await authed();
  const { id } = await params;
  const body = await readJson(req, z.object({ domain: z.string().max(254) }));
  return ok({ domain: await claimDomain(user.id, id, body.domain) }, 201);
});
