import { deleteScimUser, getScimUser, scimChangesFromBody, scimPatchChanges, scimUserResource, updateScimUser, withInviteLink } from "@/server/scim";
import { readScimJson, scimHandler, scimResponse } from "@/server/scim-http";

type Ctx = { params: Promise<{ id: string }> };

export const GET = (req: Request, ctx: Ctx) =>
  scimHandler(req, async (p) => {
    const { id } = await ctx.params;
    return scimResponse(scimUserResource(await getScimUser(p, id)));
  });

/** Replace: userName is immutable here, and `active` is applied. Other attributes are not stored. */
export const PUT = (req: Request, ctx: Ctx) =>
  scimHandler(req, async (p) => {
    const { id } = await ctx.params;
    const changes = scimChangesFromBody(await readScimJson(req));
    const result = await updateScimUser(p, id, changes);
    return scimResponse(withInviteLink(scimUserResource(result.user), result.inviteLink));
  });

/** Patch: the usual Okta and Entra deprovision call is `replace active false`. */
export const PATCH = (req: Request, ctx: Ctx) =>
  scimHandler(req, async (p) => {
    const { id } = await ctx.params;
    const changes = scimPatchChanges(await readScimJson(req));
    const result = await updateScimUser(p, id, changes);
    return scimResponse(withInviteLink(scimUserResource(result.user), result.inviteLink));
  });

/** Deprovision. The membership is removed; the account and its projects are kept. */
export const DELETE = (req: Request, ctx: Ctx) =>
  scimHandler(req, async (p) => {
    const { id } = await ctx.params;
    await deleteScimUser(p, id);
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  });
