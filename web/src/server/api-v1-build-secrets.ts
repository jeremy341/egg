import { z } from "zod";
import { requireScope, type Principal } from "@/server/api-tokens";
import { tagAudit } from "@/server/api-v1-audit";
import { endpoint, NOT_FOUND_NOTE, projectIdInput, type Endpoint } from "@/server/api-v1-kit";
import {
  buildSecretNameInput,
  buildSecretValueInput,
  deleteBuildSecretForUser,
  listBuildSecretsForUser,
  setBuildSecretForUser,
} from "@/server/build-secrets";

/**
 * Build-only secrets for Dockerfile projects: names and timestamps are listed, values are write-only.
 * They follow the environment-variable rules: the scope is checked first, then the input, then
 * ownership (404 for anything that is not the token owner's). Only production builds receive them,
 * as BuildKit `--secret`, never as build args or runtime variables.
 */

const buildSecretSchema = z
  .object({
    name: z.string().describe("The secret's id in the Dockerfile: RUN --mount=type=secret,id=NAME."),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .meta({ id: "BuildSecret" });

export async function apiListBuildSecrets(p: Principal, projectId: string) {
  requireScope(p, "env:read");
  return { names: await listBuildSecretsForUser(p.userId, projectId) };
}

export async function apiSetBuildSecret(p: Principal, projectId: string, name: string, value: string) {
  requireScope(p, "env:write");
  const saved = await tagAudit(p, "build_secret.set", () => setBuildSecretForUser(p.userId, projectId, name, value));
  // The value is write-only: only the name and timestamps go back.
  return { saved };
}

export async function apiDeleteBuildSecret(p: Principal, projectId: string, name: string) {
  requireScope(p, "env:write");
  await tagAudit(p, "build_secret.delete", () => deleteBuildSecretForUser(p.userId, projectId, name));
  return { deleted: true, name };
}

const nameParam = buildSecretNameInput.describe("The build secret's name, as the Dockerfile uses it in id=.");

export const BUILD_SECRET_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "list_build_secrets",
    method: "GET",
    path: "/projects/{projectId}/build-secrets",
    scope: "env:read",
    bucket: "read",
    tag: "Environment",
    summary: "List a project's build secret names",
    description: `List the build-only secrets of a Dockerfile project: names and timestamps. Values are never returned. Production builds receive them as BuildKit secrets; preview builds never do. ${NOT_FOUND_NOTE}`,
    pathParams: { projectId: projectIdInput },
    response: z.object({ names: z.array(buildSecretSchema) }),
    errors: [400, 404],
    run: (p, i) => apiListBuildSecrets(p, i.projectId),
  }),
  endpoint({
    id: "set_build_secret",
    method: "PUT",
    path: "/projects/{projectId}/build-secrets/{name}",
    scope: "env:write",
    bucket: "write",
    sensitive: true,
    tag: "Environment",
    summary: "Set a build-only secret",
    description: `Create or replace one build-only secret for a Dockerfile project. The value is write-only: it is stored encrypted and is never shown again. A production build can read it with \`RUN --mount=type=secret,id=NAME\`; the value stays out of image layers, build args and the runtime environment. Preview builds never receive it, so a Dockerfile that needs it fails on a preview. Only use when the user asked, and never repeat the value back in your own output. ${NOT_FOUND_NOTE}`,
    pathParams: { projectId: projectIdInput, name: nameParam },
    body: {
      value: buildSecretValueInput.describe("The secret value, up to 10000 characters. Write-only."),
    },
    response: z.object({ saved: buildSecretSchema }),
    errors: [400, 404],
    run: (p, i) => apiSetBuildSecret(p, i.projectId, i.name, i.value),
  }),
  endpoint({
    id: "delete_build_secret",
    method: "DELETE",
    path: "/projects/{projectId}/build-secrets/{name}",
    scope: "env:write",
    bucket: "write",
    tag: "Environment",
    summary: "Remove a build-only secret",
    description: `Remove one build-only secret. Returns 404 when no secret has that name. The next production build no longer receives it. Only use when the user asked. ${NOT_FOUND_NOTE}`,
    pathParams: { projectId: projectIdInput, name: nameParam },
    response: z.object({ deleted: z.boolean(), name: z.string() }),
    errors: [400, 404],
    destructive: true,
    run: (p, i) => apiDeleteBuildSecret(p, i.projectId, i.name),
  }),
];
