import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { audit } from "@/server/audit";
import { getDb, schema, withLockRetry } from "@/server/db";
import { NOTIFICATION_EVENTS, type NotificationEvent } from "@/server/db/schema";
import { mailConfigured, sendMail } from "@/server/mail";
import { getSmtpSettings, sendMail as sendSmtpMail } from "@/server/smtp";

/**
 * Event emails to a person's own verified address, one choice per event kind, for the projects they
 * own. Every account starts with all of them off, so nothing is sent until someone opts in.
 *
 * Only the event kinds in NOTIFICATION_EVENTS can be chosen. Sign-in codes, invitations, ownership
 * transfers and security notices never go through this module, so there is no setting that could
 * switch them off. Alert and deployment messages reach here only through notifyDestinations, which
 * already honours the alert channel and mutes.
 */

export type EventEmailPrefs = Record<NotificationEvent, boolean>;

/** The input is strict: an unknown key, such as one for security mail, is refused rather than ignored. */
export const eventEmailPrefsInput = z
  .object(Object.fromEntries(NOTIFICATION_EVENTS.map((event) => [event, z.boolean().optional()])) as Record<NotificationEvent, z.ZodOptional<z.ZodBoolean>>)
  .strict()
  .refine((v) => NOTIFICATION_EVENTS.some((event) => v[event] !== undefined), "Send at least one choice to change.");

/** The choices the account holds. Kinds without a row are off. */
export async function getEventEmailPrefs(userId: string): Promise<EventEmailPrefs> {
  const db = await getDb();
  const rows = await db
    .select({ event: schema.userEventEmails.event, enabled: schema.userEventEmails.enabled })
    .from(schema.userEventEmails)
    .where(eq(schema.userEventEmails.userId, userId));
  const prefs = Object.fromEntries(NOTIFICATION_EVENTS.map((event) => [event, false])) as EventEmailPrefs;
  for (const row of rows) {
    if (NOTIFICATION_EVENTS.includes(row.event)) prefs[row.event] = row.enabled;
  }
  return prefs;
}

/** Change only the kinds sent, and return every choice after the change. */
export async function setEventEmailPrefs(userId: string, raw: unknown): Promise<EventEmailPrefs> {
  const input = eventEmailPrefsInput.parse(raw);
  const changes = NOTIFICATION_EVENTS.filter((event) => input[event] !== undefined);
  const now = new Date();
  const db = await getDb();
  await withLockRetry(() =>
    db.transaction(async (tx) => {
      for (const event of changes) {
        const enabled = input[event] as boolean;
        await tx
          .insert(schema.userEventEmails)
          .values({ userId, event, enabled, updatedAt: now })
          .onConflictDoUpdate({
            target: [schema.userEventEmails.userId, schema.userEventEmails.event],
            set: { enabled, updatedAt: now },
          });
      }
    })
  );
  await audit(userId, "notify_email.set", null, Object.fromEntries(changes.map((event) => [event, input[event] as boolean])));
  return getEventEmailPrefs(userId);
}

/**
 * Email the owner of a project about one event, if the owner chose that kind, the address is verified,
 * and the instance has a mail transport. Never throws: a failed send is logged without the address.
 */
export async function sendEventEmailsForProject(
  projectId: string,
  event: NotificationEvent,
  message: { title: string; detail: string; link: string }
): Promise<void> {
  try {
    const db = await getDb();
    const owner = await db
      .select({ userId: schema.projects.userId, email: schema.users.email, verified: schema.users.emailVerified })
      .from(schema.projects)
      .innerJoin(schema.users, eq(schema.users.id, schema.projects.userId))
      .where(eq(schema.projects.id, projectId))
      .get();
    if (!owner?.email || !owner.verified) return;
    const choice = await db
      .select({ enabled: schema.userEventEmails.enabled })
      .from(schema.userEventEmails)
      .where(and(eq(schema.userEventEmails.userId, owner.userId), eq(schema.userEventEmails.event, event)))
      .get();
    if (choice?.enabled !== true) return;
    const subject = message.title.replace(/[\r\n]+/g, " ").slice(0, 200);
    const text =
      `${message.title}\n${message.detail}\n${message.link}\n\n` +
      "You get this email because you chose it. Change your event email settings to stop it.\n";
    await deliver(owner.email, subject, text);
  } catch (err) {
    console.warn("event email failed", err instanceof Error ? err.name : "error");
  }
}

/** The instance's transport: the mail webhook when set, otherwise SMTP. Throws when neither delivered. */
async function deliver(to: string, subject: string, text: string): Promise<void> {
  if (mailConfigured()) {
    if (!(await sendMail({ to, subject, text }))) throw new Error("mail webhook failed");
    return;
  }
  const settings = await getSmtpSettings();
  if (!settings) return;
  await sendSmtpMail(settings, to, subject, text);
}
