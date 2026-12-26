import { scimBaseUrl, provisionScimUser, listScimUsers, scimUserResource, withInviteLink } from "@/server/scim";
import { pageParam, parseUserNameFilter, readScimJson, scimHandler, scimResponse, SCIM_LIST_SCHEMA } from "@/server/scim-http";
import { HttpError } from "@/server/http";

/** SCIM Users: list (with `filter=userName eq "..."` and paging) and provision. */
export const GET = (req: Request) =>
  scimHandler(req, async (p) => {
    const url = new URL(req.url);
    const email = parseUserNameFilter(url.searchParams.get("filter"));
    const startIndex = Math.max(1, pageParam(url.searchParams.get("startIndex"), 1, Number.MAX_SAFE_INTEGER, "startIndex"));
    const count = pageParam(url.searchParams.get("count"), 100, 200, "count");
    const page = await listScimUsers(p, { email, startIndex, count });
    return scimResponse({
      schemas: [SCIM_LIST_SCHEMA],
      totalResults: page.total,
      startIndex,
      itemsPerPage: page.users.length,
      Resources: page.users.map((user) => scimUserResource(user)),
    });
  });

export const POST = (req: Request) =>
  scimHandler(req, async (p) => {
    const body = await readScimJson(req);
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new HttpError(400, "Request body must be a SCIM User object.", "invalidSyntax");
    }
    const result = await provisionScimUser(p, (body as { userName?: unknown }).userName);
    return scimResponse(withInviteLink(scimUserResource(result.user), result.inviteLink), 201, {
      Location: `${scimBaseUrl()}/Users/${result.user.id}`,
    });
  });
