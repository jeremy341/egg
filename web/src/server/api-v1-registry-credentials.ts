import { z } from "zod";
import { requireScope, type Principal } from "@/server/api-tokens";
import { tagAudit } from "@/server/api-v1-audit";
import { endpoint, NOT_FOUND_NOTE, projectIdInput, type Endpoint } from "@/server/api-v1-kit";
import {
  deleteRegistryCredentialForUser,
  listRegistryCredentialsForUser,
  registryHostInput,
  setRegistryCredentialForUser,
} from "@/server/registry-credentials";

/**
 * The registry credential endpoints: one Docker registry credential per host
 * per project, used when a deploy pulls the project's prebuilt Compose images.
 * They follow the same rules as the project variable endpoints in
 * `api-v1-more.ts`: the scope is checked first, then the input, then ownership
 * (404 for anything that is not the token owner's). The secret is write-only:
 * like an environment value, it is stored sealed and is never returned after it
 * is set.
 */

const credentialSchema = z
  .object({
    registry: z.string().describe("The registry host, lowercased, with optional port."),
    username: z.string(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .meta({ id: "RegistryCredential" });

export async function apiListRegistryCredentials(p: Principal, projectId: string) {
  requireScope(p, "deployments:read");
  return { credentials: await listRegistryCredentialsForUser(p.userId, projectId) };
}

export async function apiSetRegistryCredential(p: Principal, projectId: string, registry: string, username: string, secret: string) {
  requireScope(p, "deployments:write");
  const saved = await tagAudit(p, "registry.set", () =>
    setRegistryCredentialForUser(p.userId, projectId, { registry, username, secret })
  );
  // Only the registry, username and timestamps go back. The secret is write-only.
  return { credential: saved };
}

export async function apiDeleteRegistryCredential(p: Principal, projectId: string, registry: string) {
  requireScope(p, "deployments:write");
  await tagAudit(p, "registry.delete", () => deleteRegistryCredentialForUser(p.userId, projectId, registry));
  return { deleted: true, registry };
}

const registry = registryHostInput.describe(
  "The registry host, such as ghcr.io, registry.example.com:5000 or docker.io. One credential is stored per host."
);

export const REGISTRY_CREDENTIAL_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "list_project_registry_credentials",
    method: "GET",
    path: "/projects/{projectId}/registry-credentials",
    scope: "deployments:read",
    bucket: "read",
    tag: "Deployments",
    summary: "List a project's registry credentials",
    description: `List the Docker registry credentials stored on a project: one per host, each with its username and timestamps. Secrets are never returned by any endpoint; they are used only on the container while a deploy pulls the project's Compose images. ${NOT_FOUND_NOTE}`,
    pathParams: { projectId: projectIdInput },
    response: z.object({ credentials: z.array(credentialSchema) }),
    errors: [400, 404],
    run: (p, i) => apiListRegistryCredentials(p, i.projectId),
  }),
  endpoint({
    id: "set_project_registry_credential",
    method: "PUT",
    path: "/projects/{projectId}/registry-credentials/{registry}",
    scope: "deployments:write",
    bucket: "write",
    tag: "Deployments",
    summary: "Store a registry credential",
    description: `Create or replace the credential for one registry host, used to authenticate the deploy-time pull of the project's prebuilt Compose images (private image sources need this). The secret is write-only: it is stored encrypted and is never shown again, so keep it in your own password manager. Saving a credential for a host the project does not use changes nothing until the next deploy. Only use when the user asked, and never repeat the secret back in your own output. ${NOT_FOUND_NOTE}`,
    pathParams: { projectId: projectIdInput, registry },
    body: {
      username: z.string().trim().min(1).max(255).describe("The registry username (or its access-token login name)."),
      secret: z.string().min(1).max(4096).describe("The registry password or access token. Write-only."),
    },
    response: z.object({ credential: credentialSchema }),
    errors: [400, 404],
    run: (p, i) => apiSetRegistryCredential(p, i.projectId, i.registry, i.username, i.secret),
  }),
  endpoint({
    id: "delete_project_registry_credential",
    method: "DELETE",
    path: "/projects/{projectId}/registry-credentials/{registry}",
    scope: "deployments:write",
    bucket: "write",
    tag: "Deployments",
    summary: "Remove a registry credential",
    description: `Remove the credential stored for one registry host. Returns 404 when none is stored there. The next deploy of the project pulls that host's images without authentication again. Only use when the user asked. ${NOT_FOUND_NOTE}`,
    pathParams: { projectId: projectIdInput, registry },
    response: z.object({ deleted: z.boolean(), registry: z.string() }),
    errors: [400, 404],
    destructive: true,
    run: (p, i) => apiDeleteRegistryCredential(p, i.projectId, i.registry),
  }),
];
