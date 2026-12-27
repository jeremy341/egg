import { z } from "zod";
import { isInstanceAdmin } from "@/server/admin-identity";
import { type Principal } from "@/server/api-tokens";
import { endpoint, type Endpoint } from "@/server/api-v1-kit";
import { HttpError } from "@/server/http";
import { getSmtpSettings, saveSmtpSettings, smtpSettingsInput } from "@/server/smtp";

const smtpSettingsSchema = z.object({
  host: z.string(),
  port: z.number().int(),
  username: z.string().nullable(),
  fromAddress: z.string(),
  secure: z.boolean(),
  hasPassword: z.boolean(),
});

const smtpSettingsResponse = z.object({ settings: smtpSettingsSchema.nullable() });

async function requireAdmin(p: Principal): Promise<void> {
  if (!(await isInstanceAdmin(p.userId))) {
    throw new HttpError(403, "Only an instance administrator can manage SMTP settings.", "forbidden");
  }
}

export async function apiGetSmtpSettings(p: Principal) {
  await requireAdmin(p);
  return { settings: await getSmtpSettings() };
}

export async function apiSaveSmtpSettings(p: Principal, input: z.output<typeof smtpSettingsInput>) {
  await requireAdmin(p);
  return { settings: await saveSmtpSettings(input, p.userId) };
}

export const SMTP_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "get_smtp_settings",
    method: "GET",
    path: "/smtp",
    scope: "projects:read",
    bucket: "read",
    tag: "Notifications",
    summary: "Get instance SMTP settings",
    description: "Read the instance-wide email delivery settings. Requires an instance administrator and the broad projects:read scope because the API has no dedicated instance-settings read scope. The SMTP password is never returned; hasPassword only says whether one is saved.",
    response: smtpSettingsResponse,
    errors: [403],
    run: (p) => apiGetSmtpSettings(p),
  }),
  endpoint({
    id: "save_smtp_settings",
    method: "PUT",
    path: "/smtp",
    scope: "projects:write",
    bucket: "write",
    tag: "Notifications",
    summary: "Set instance SMTP settings",
    description: "Configure the instance-wide SMTP server used by email notification destinations. Only an instance administrator can call this endpoint. Omit password to keep the saved password (not possible when the host changes); the response never contains it.",
    body: smtpSettingsInput.shape,
    response: smtpSettingsResponse,
    errors: [400, 403],
    run: (p, i) => apiSaveSmtpSettings(p, i),
  }),
];
