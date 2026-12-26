import { z } from "zod";
import { assertAccountWideToken, type Principal } from "@/server/api-tokens";
import { endpoint, type Endpoint } from "@/server/api-v1-kit";
import { getScimToken, issueScimToken, revokeScimToken } from "@/server/scim";

/**
 * The SCIM provisioning token for an organization. It is a credential, so the token management is
 * account-wide only: a project-limited token cannot reach it. Owners and admins of the organization
 * only; anyone else gets 404 for an organization they are not in and 403 for one they hold a lower role in.
 */

const orgIdInput = z.string().trim().min(1).max(100).describe("The organization's id, from list_organizations.");

const scimTokenSchema = z.object({
  id: z.string(),
  prefix: z.string().describe("The first characters of the token, so tokens can be told apart. The secret is never shown again."),
  createdBy: z.string().describe("The user whose authority the token acts with."),
  createdAt: z.string().datetime(),
  lastUsedAt: z.string().datetime().nullable(),
});

export async function apiGetScimToken(p: Principal, orgId: string) {
  assertAccountWideToken(p);
  return { token: await getScimToken(p.userId, orgId) };
}

/** Create the token, or rotate it. The previous token stops working at once. */
export async function apiSetScimToken(p: Principal, orgId: string) {
  assertAccountWideToken(p);
  const issued = await issueScimToken(p.userId, orgId);
  return { token: issued.token, secret: issued.secret, rotated: issued.rotated };
}

export async function apiRevokeScimToken(p: Principal, orgId: string) {
  assertAccountWideToken(p);
  await revokeScimToken(p.userId, orgId);
  return { revoked: true, orgId };
}

export const ORG_SCIM_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "get_org_scim_token",
    method: "GET",
    path: "/organizations/{orgId}/scim-token",
    scope: "orgs:manage",
    bucket: "read",
    tag: "Account",
    summary: "Read the organization's SCIM token",
    description:
      "Read the active SCIM provisioning token for an organization: its id, prefix and last use. The secret is never returned by this call. Owners and admins only. Returns token null when none is active.",
    pathParams: { orgId: orgIdInput },
    response: z.object({ token: scimTokenSchema.nullable() }),
    errors: [403, 404],
    run: (p, i) => apiGetScimToken(p, i.orgId),
  }),
  endpoint({
    id: "set_org_scim_token",
    method: "PUT",
    path: "/organizations/{orgId}/scim-token",
    scope: "orgs:manage",
    bucket: "write",
    sensitive: true,
    tag: "Account",
    summary: "Create or rotate the organization's SCIM token",
    description:
      "Create the organization's SCIM token, or rotate it. Rotating revokes the previous token at once, so update the identity provider with the new secret straight away. The secret is shown once in this response and is stored only as a hash. The token can manage the organization's members as members and guests only, through /api/scim/v2. Owners and admins only.",
    pathParams: { orgId: orgIdInput },
    response: z.object({ token: scimTokenSchema, secret: z.string(), rotated: z.boolean() }),
    errors: [403, 404],
    run: (p, i) => apiSetScimToken(p, i.orgId),
  }),
  endpoint({
    id: "revoke_org_scim_token",
    method: "DELETE",
    path: "/organizations/{orgId}/scim-token",
    scope: "orgs:manage",
    bucket: "write",
    tag: "Account",
    summary: "Revoke the organization's SCIM token",
    description:
      "Revoke the active SCIM token for an organization. Provisioning through it stops immediately. Members already added keep their membership; deprovision them first if needed. Owners and admins only.",
    pathParams: { orgId: orgIdInput },
    response: z.object({ revoked: z.boolean(), orgId: z.string() }),
    errors: [403, 404],
    destructive: true,
    run: (p, i) => apiRevokeScimToken(p, i.orgId),
  }),
];
