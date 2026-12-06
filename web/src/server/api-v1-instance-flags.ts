import { z } from "zod";
import { requireScope, type Principal } from "@/server/api-tokens";
import { endpoint, type Endpoint } from "@/server/api-v1-kit";
import {
  getInstanceFlags,
  setFlag,
  requireInstanceFlagAdmin,
} from "@/server/instance-flags";

const flagKey = z.string().trim().min(1).max(64).describe("A supported instance flag key.");
const flagValue = z.string().max(560).describe("A flag value: true/false for switches, or up to 280 characters for the announcement.");

const flagsSchema = z.object({
  signups_enabled: z.string(),
  servers_enabled: z.string(),
  announcement: z.string(),
});

export async function apiGetInstanceFlags(p: Principal) {
  requireScope(p, "projects:read");
  await requireInstanceFlagAdmin(p.userId, "read");
  return { flags: await getInstanceFlags() };
}

export async function apiSetInstanceFlag(p: Principal, input: { key: string; value: string }) {
  requireScope(p, "projects:write");
  const flag = await setFlag(input.key, input.value, p.userId);
  return { flag };
}

export const INSTANCE_FLAG_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "get_instance_flags",
    method: "GET",
    path: "/instance-flags",
    scope: "projects:read",
    bucket: "read",
    tag: "Account",
    summary: "Read instance settings",
    description: "Read all instance-wide signup, server-connection, and announcement flags. Requires an instance administrator and the broad projects:read scope because the API has no dedicated instance-settings read scope.",
    response: z.object({ flags: flagsSchema }),
    errors: [403],
    run: (p) => apiGetInstanceFlags(p),
  }),
  endpoint({
    id: "set_instance_flag",
    method: "PUT",
    path: "/instance-flags",
    scope: "projects:write",
    bucket: "write",
    tag: "Account",
    summary: "Change an instance setting",
    description: "Set one allow-listed instance flag. Sign-up and server-connection switches accept true or false; announcement accepts up to 280 characters. Requires an instance administrator and projects:write.",
    body: {
      key: flagKey,
      value: flagValue,
    },
    response: z.object({ flag: z.object({ key: z.string(), value: z.string() }) }),
    errors: [400, 403],
    run: (p, input) => apiSetInstanceFlag(p, input),
  }),
];
