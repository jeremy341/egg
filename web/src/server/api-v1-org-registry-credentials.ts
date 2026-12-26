import { z } from "zod";
import { assertAccountWideToken, requireScope, type Principal } from "@/server/api-tokens";
import { endpoint, NOT_FOUND_NOTE, type Endpoint } from "@/server/api-v1-kit";
import {
  deleteOrgRegistryCredential,
  listOrgRegistryCredentials,
  registryHostInput,
  setOrgRegistryCredential,
} from "@/server/registry-credentials";

/**
 * Organization registry logins: one per registry host, used by every project of the organization
 * when it pulls a prebuilt image or logs in for a Dockerfile base image. A project's own login for
 * the same host wins. They are credentials, so these endpoints are account-wide tokens only, and
 * only the organization's owners and admins can reach them: anyone else gets 404 for an organization
 * they are not in and 403 for a role below admin. The secret is write-only.
 */

const orgIdInput = z.string().trim().min(1).max(100).describe("The organization's id, from list_organizations.");
const registry = registryHostInput.describe("The registry host, such as ghcr.io, registry.example.com:5000 or docker.io.");

const orgCredentialSchema = z
  .object({
    registry: z.string().describe("The registry host, lowercased, with optional port."),
    username: z.string(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .meta({ id: "OrgRegistryCredential" });

export async function apiListOrgRegistryCredentials(p: Principal, orgId: string) {
  assertAccountWideToken(p);
  requireScope(p, "orgs:manage");
  return { logins: await listOrgRegistryCredentials(p.userId, orgId) };
}

export async function apiSetOrgRegistryCredential(p: Principal, orgId: string, host: string, username: string, secret: string) {
  assertAccountWideToken(p);
  requireScope(p, "orgs:manage");
  // Only the registry, username and timestamps go back. The secret is write-only.
  return { saved: await setOrgRegistryCredential(p.userId, orgId, { registry: host, username, secret }) };
}

export async function apiDeleteOrgRegistryCredential(p: Principal, orgId: string, host: string) {
  assertAccountWideToken(p);
  requireScope(p, "orgs:manage");
  await deleteOrgRegistryCredential(p.userId, orgId, host);
  return { deleted: true, registry: host };
}

export const ORG_REGISTRY_CREDENTIAL_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "list_org_registry_credentials",
    method: "GET",
    path: "/organizations/{orgId}/registry-credentials",
    scope: "orgs:manage",
    bucket: "read",
    tag: "Account",
    summary: "List an organization's registry logins",
    description: `List the registry logins an organization shares with its projects: one per host, with username and timestamps. Secrets are never returned. Owners and admins only, with an account-wide token. ${NOT_FOUND_NOTE}`,
    pathParams: { orgId: orgIdInput },
    response: z.object({ logins: z.array(orgCredentialSchema) }),
    errors: [403, 404],
    run: (p, i) => apiListOrgRegistryCredentials(p, i.orgId),
  }),
  endpoint({
    id: "set_org_registry_credential",
    method: "PUT",
    path: "/organizations/{orgId}/registry-credentials/{registry}",
    scope: "orgs:manage",
    bucket: "write",
    sensitive: true,
    tag: "Account",
    summary: "Store an organization registry login",
    description: `Create or replace the login for one registry host that every project of the organization uses to pull images from it. The secret is write-only: it is sealed and never shown again. A project's own login for the same host takes precedence. A project uses the login only while it is in this organization. Owners and admins only, with an account-wide token. ${NOT_FOUND_NOTE}`,
    pathParams: { orgId: orgIdInput, registry },
    body: {
      username: z.string().trim().min(1).max(255).describe("The registry username (or its access-token login name)."),
      secret: z.string().min(1).max(4096).describe("The registry password or access token. Write-only."),
    },
    response: z.object({ saved: orgCredentialSchema }),
    errors: [400, 403, 404],
    run: (p, i) => apiSetOrgRegistryCredential(p, i.orgId, i.registry, i.username, i.secret),
  }),
  endpoint({
    id: "delete_org_registry_credential",
    method: "DELETE",
    path: "/organizations/{orgId}/registry-credentials/{registry}",
    scope: "orgs:manage",
    bucket: "write",
    tag: "Account",
    summary: "Remove an organization registry login",
    description: `Remove the organization's login for one registry host. Returns 404 when none is stored there. Projects of the organization stop using it at their next deploy. Owners and admins only, with an account-wide token. ${NOT_FOUND_NOTE}`,
    pathParams: { orgId: orgIdInput, registry },
    response: z.object({ deleted: z.boolean(), registry: z.string() }),
    errors: [403, 404],
    destructive: true,
    run: (p, i) => apiDeleteOrgRegistryCredential(p, i.orgId, i.registry),
  }),
];
