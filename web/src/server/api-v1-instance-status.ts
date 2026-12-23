import { z } from "zod";
import { isInstanceAdmin } from "@/server/admin-identity";
import type { Principal } from "@/server/api-tokens";
import { endpoint, type Endpoint } from "@/server/api-v1-kit";
import { HttpError } from "@/server/http";
import { instanceStatus } from "@/server/instance-status";

const checkSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.enum(["ok", "warn", "fail"]),
  detail: z.string(),
  fix: z.string().optional(),
});

const responseSchema = z.object({ checks: z.array(checkSchema) });

export async function apiGetInstanceStatus(principal: Principal) {
  if (!(await isInstanceAdmin(principal.userId))) {
    throw new HttpError(403, "Only an instance administrator can read instance health.", "forbidden");
  }
  return { checks: await instanceStatus() };
}

export const INSTANCE_STATUS_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "get_instance_status",
    method: "GET",
    path: "/instance-status",
    scope: "projects:read",
    bucket: "read",
    tag: "Account",
    summary: "Read instance health",
    description: "Read the current instance health checks. Requires an instance administrator; secret values are never returned.",
    response: responseSchema,
    errors: [403],
    run: (principal) => apiGetInstanceStatus(principal),
  }),
];
