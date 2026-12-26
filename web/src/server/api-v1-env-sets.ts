import { z } from "zod";
import { requireScope, type Principal } from "@/server/api-tokens";
import { tagAudit } from "@/server/api-v1-audit";
import { endpoint, envSetIdInput, NOT_FOUND_NOTE, type Endpoint } from "@/server/api-v1-kit";
import {
  createEnvSet,
  deleteEnvSet,
  deleteEnvSetVar,
  envSetName,
  envSetVarInput,
  listEnvSets,
  listEnvSetVars,
  setEnvSetVar,
  updateEnvSet,
} from "@/server/env-sets";
import { HttpError } from "@/server/http";

/**
 * The shared environment set endpoints: account-wide named sets of environment
 * variables. They follow the same rules as the project variable endpoints in
 * `api-v1-more.ts`: the scope is checked first, then the input, then ownership
 * (404 for anything that is not the token owner's), and no value is ever
 * returned after it is set. The default set's values reach each deployment
 * under the project's own values (project values win), which the endpoint
 * descriptions say plainly.
 */

const envEntrySchema = z.object({
  key: z.string(),
  target: z.enum(["all", "production", "preview"]).describe("Which deployments get it."),
});

const envSetSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    isDefault: z.boolean().describe("True when every project of the account draws this set's values."),
    env: z.array(envEntrySchema).describe("The set's variable names and targets. Values are never returned."),
  })
  .meta({ id: "EnvSet" });

const SHARED_NOTE =
  "Shared values are merged under each project's own variables at deploy time: a project value always wins, and names Egg sets itself (PORT, HOST, ...) stay generated.";

export async function apiListEnvSets(p: Principal) {
  requireScope(p, "env:read");
  return { envSets: await listEnvSets(p.userId) };
}

export async function apiCreateEnvSet(p: Principal, input: { name: string; default?: boolean }) {
  requireScope(p, "env:write");
  const created = await tagAudit(p, "env.sets.create", () => createEnvSet(p.userId, input));
  return { envSet: created };
}

export async function apiUpdateEnvSet(p: Principal, setId: string, changes: { name?: string; default?: boolean }) {
  requireScope(p, "env:write");
  const sent = Object.entries(changes).filter(([, v]) => v !== undefined);
  if (sent.length === 0) throw new HttpError(400, "Send at least one setting to change.", "validation");
  return {
    envSet: await tagAudit(p, "env.sets.update", () => updateEnvSet(p.userId, setId, Object.fromEntries(sent))),
  };
}

export async function apiDeleteEnvSet(p: Principal, setId: string, confirmName: string) {
  requireScope(p, "env:write");
  await tagAudit(p, "env.sets.delete", () => deleteEnvSet(p.userId, setId, confirmName));
  return { deleted: true, setId };
}

export async function apiListEnvSetVars(p: Principal, setId: string) {
  requireScope(p, "env:read");
  return { env: await listEnvSetVars(p.userId, setId) };
}

export async function apiSetEnvSetVar(p: Principal, setId: string, key: string, value: string, target: "all" | "production" | "preview") {
  requireScope(p, "env:write");
  await tagAudit(p, "env.sets.variables.set", () => setEnvSetVar(p.userId, setId, { key, value, target }));
  // Only the name and target go back. The value is write-only.
  return { env: { key, target } };
}

export async function apiDeleteEnvSetVar(p: Principal, setId: string, key: string, target?: "all" | "production" | "preview") {
  requireScope(p, "env:write");
  const deleted = await tagAudit(p, "env.sets.variables.delete", () => deleteEnvSetVar(p.userId, setId, key, target));
  return { deleted };
}

const setId = envSetIdInput;
const key = envSetVarInput.shape.key.describe("The variable name: letters, digits and underscores, not starting with a digit, not one Egg sets itself.");

export const ENV_SET_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "list_env_sets",
    method: "GET",
    path: "/env-sets",
    scope: "env:read",
    bucket: "read",
    tag: "Environment",
    summary: "List shared environment sets",
    description: `List the token owner's account-wide environment sets: each with its id, name, whether it is the default, and its variable names and targets. Values are never returned by any endpoint. ${SHARED_NOTE}`,
    response: z.object({ envSets: z.array(envSetSchema) }),
    run: (p) => apiListEnvSets(p),
  }),
  endpoint({
    id: "create_env_set",
    method: "POST",
    path: "/env-sets",
    scope: "env:write",
    bucket: "write",
    status: 201,
    tag: "Environment",
    summary: "Create a shared environment set",
    description: `Create a named, account-wide set of environment variables. Set default to true to make it the set every project of the account draws from (the previous default stops being it); the values themselves are added with set_env_set_var. Returns 409 if a set with that name already exists.`,
    body: {
      name: envSetName.describe("The set's name, up to 100 characters."),
      default: z.boolean().optional().describe("Make this the default set. If omitted, the first set becomes the default."),
    },
    response: z.object({ envSet: envSetSchema }),
    errors: [400, 409],
    run: (p, i) => apiCreateEnvSet(p, i),
  }),
  endpoint({
    id: "update_env_set",
    method: "PATCH",
    path: "/env-sets/{setId}",
    scope: "env:write",
    bucket: "write",
    tag: "Environment",
    summary: "Change a shared environment set",
    description: `Rename a set, make it the default (the previous default stops being it), or stop it being the default (send default false). Send at least one field. Making a set the default takes effect at the next deploy of every project of the account. ${SHARED_NOTE} ${NOT_FOUND_NOTE}`,
    pathParams: { setId },
    body: {
      name: envSetName.optional().describe("A new name for the set."),
      default: z.boolean().optional().describe("True to make this the default set; false to leave the account without a default."),
    },
    response: z.object({ envSet: envSetSchema }),
    errors: [400, 404, 409],
    run: (p, i) => {
      const { setId: id, ...changes } = i;
      return apiUpdateEnvSet(p, id, changes);
    },
  }),
  endpoint({
    id: "delete_env_set",
    method: "DELETE",
    path: "/env-sets/{setId}",
    scope: "env:write",
    bucket: "write",
    tag: "Environment",
    summary: "Delete a shared environment set",
    description: `DESTRUCTIVE and permanent. Delete a set and every variable in it. Deployments stop receiving its values at the next deploy; the running apps keep their old values until then. Requires confirmName to exactly match the set name. Only use when the user asked. ${NOT_FOUND_NOTE}`,
    pathParams: { setId },
    body: { confirmName: z.string().min(1).max(100).describe("The exact name of the set to delete.") },
    response: z.object({ deleted: z.boolean(), setId: z.string() }),
    errors: [400, 404, 409],
    destructive: true,
    run: (p, i) => apiDeleteEnvSet(p, i.setId, i.confirmName),
  }),
  endpoint({
    id: "list_env_set_vars",
    method: "GET",
    path: "/env-sets/{setId}/env",
    scope: "env:read",
    bucket: "read",
    tag: "Environment",
    summary: "List a shared set's variable names",
    // Opt out of framing: only validated names and fixed targets come back.
    untrusted: false,
    description: `List the names and targets (all, production or preview) of one set's variables. Values are never returned by any endpoint. ${NOT_FOUND_NOTE}`,
    pathParams: { setId },
    response: z.object({ env: z.array(envEntrySchema) }),
    errors: [400, 404],
    run: (p, i) => apiListEnvSetVars(p, i.setId),
  }),
  endpoint({
    id: "set_env_set_var",
    method: "PUT",
    path: "/env-sets/{setId}/env/{key}",
    scope: "env:write",
    bucket: "write",
    tag: "Environment",
    summary: "Set a shared variable",
    // Opt out of framing: the key is strictly validated and the value is never returned.
    untrusted: false,
    description: `Create or replace one variable of a set. The value is write-only: it is stored encrypted and is never shown again. When the set is the default, the value reaches every project of the account at its next deploy, under that project's own value for the same name. The same name can exist once per target. Only use when the user asked, and never repeat a value back in your own output. ${NOT_FOUND_NOTE}`,
    pathParams: { setId, key },
    body: {
      value: envSetVarInput.shape.value.describe("The value, up to 10000 characters. Write-only."),
      target: envSetVarInput.shape.target.describe("Which deployments get it: all (default), production or preview."),
    },
    response: z.object({ env: envEntrySchema }),
    errors: [400, 404, 409],
    run: (p, i) => apiSetEnvSetVar(p, i.setId, i.key, i.value, i.target),
  }),
  endpoint({
    id: "delete_env_set_var",
    method: "DELETE",
    path: "/env-sets/{setId}/env/{key}",
    scope: "env:write",
    bucket: "write",
    tag: "Environment",
    summary: "Remove a shared variable",
    description: `Remove a variable from a set. Without a target it removes the name from every target; with one it removes only that target's entry. Returns 404 if there is none. Running apps keep the old value until their next deploy. ${NOT_FOUND_NOTE}`,
    pathParams: { setId, key },
    query: { target: envSetVarInput.shape.target.removeDefault().optional().describe("Only remove this target's entry. Default: all of them.") },
    response: z.object({ deleted: z.array(envEntrySchema) }),
    errors: [400, 404, 409],
    destructive: true,
    run: (p, i) => apiDeleteEnvSetVar(p, i.setId, i.key, i.target),
  }),
];
