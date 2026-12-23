import { count, eq } from "drizzle-orm";
import { isInstanceAdmin } from "@/server/admin-identity";
import { backupStatus } from "@/server/backups";
import { config, githubConfigured, isLoopbackHost, signInMethods } from "@/server/config";
import { getDb, schema } from "@/server/db";
import { HttpError } from "@/server/http";
import { getFlag } from "@/server/instance-flags";
import { mailConfigured } from "@/server/mail";
import { getSmtpSettings } from "@/server/smtp";
import { repoLink } from "@/lib/developer";

/**
 * One thing an operator sets up after first boot. Everything here reaches the browser, so the
 * text is written from booleans and counts only, never from a configured value.
 */
export type SetupItem = {
  id: string;
  title: string;
  done: boolean;
  /** Egg works without it under the current settings. */
  optional: boolean;
  detail: string;
  link: { href: string; label: string };
};

const guide = (anchor: string) => repoLink(`docs/selfhost/README.md#${anchor}`);

/** A check returns null when it does not apply to this instance. */
type Check = () => Promise<SetupItem | null> | SetupItem | null;

/** SMTP with a username but no password fails when it sends, so it does not count as a transport. */
async function mailTransport() {
  const webhook = mailConfigured();
  const smtp = webhook ? null : await getSmtpSettings();
  const noPassword = Boolean(smtp?.username && !smtp.hasPassword);
  return { webhook, noPassword, ready: webhook || (smtp !== null && !noPassword) };
}

async function signIn(): Promise<SetupItem> {
  const methods = signInMethods();
  const usable = [
    methods.hackClub && "Hack Club",
    methods.oidc && "your OpenID Connect provider",
    methods.passwordAccounts && "email and password",
    methods.emailCode && (await mailTransport()).ready && "an email code",
    methods.local && "the local owner password",
  ].filter((name): name is string => Boolean(name));
  return {
    id: "sign-in",
    title: "Sign-in method",
    done: usable.length > 0,
    optional: false,
    detail: usable.length
      ? `Sign-in is set up with ${new Intl.ListFormat("en").format(usable)}.`
      : "No working sign-in method is set up for a production install.",
    link: { href: guide("how-sign-in-works"), label: "How sign-in works" },
  };
}

function https(): SetupItem | null {
  const url = new URL(config().APP_URL);
  // A copy that only this computer can reach needs no certificate.
  if (isLoopbackHost(url.hostname)) return null;
  const done = url.protocol === "https:";
  return {
    id: "https",
    title: "HTTPS address",
    done,
    optional: false,
    detail: done
      ? "The public address uses HTTPS, so sign-in cookies travel encrypted."
      : "The public address uses plain HTTP, so set APP_URL to an https address.",
    link: { href: guide("https-and-ports"), label: "Set up HTTPS" },
  };
}

async function signups(): Promise<SetupItem | null> {
  const methods = signInMethods();
  // Only the other methods can create an account; without one there is nothing to restrict.
  if (!methods.hackClub && !methods.oidc && !methods.passwordAccounts && !methods.emailCode) return null;
  const mode = config().SIGNUP_MODE;
  const closed = mode === "closed" || (await getFlag("signups_enabled")) === "false";
  const done = closed || mode === "invite_only";
  return {
    id: "signups",
    title: "Who can sign up",
    done,
    optional: false,
    detail: closed
      ? "New sign-ups are closed."
      : done
        ? "New accounts need an invitation."
        : "Anyone who can reach this instance can create an account.",
    link: { href: guide("sign-in"), label: "Change who can sign up" },
  };
}

function githubApp(): SetupItem {
  // The slug is what builds the install link, so the App is not usable from the screens without it.
  const done = githubConfigured() && Boolean(config().GITHUB_APP_SLUG);
  return {
    id: "github-app",
    title: "GitHub App",
    done,
    optional: true,
    detail: done
      ? "The GitHub App settings are filled in, though this list does not test them with GitHub."
      : "Private repositories, deploy on push and pull request previews need a GitHub App.",
    link: { href: "/docs/selfhost#selfhost-apps", label: "GitHub App guide" },
  };
}

async function email(): Promise<SetupItem> {
  const { webhook, noPassword, ready } = await mailTransport();
  return {
    id: "email",
    title: "Email delivery",
    done: ready,
    optional: !config().EMAIL_CODE_SIGNIN,
    detail: webhook
      ? "An email webhook is set up for sign-in codes and invitations."
      : noPassword
        ? "SMTP has a username but no saved password."
        : ready
          ? "SMTP is saved for sign-in codes and alerts, while invitation links are still shared by hand."
          : "Egg cannot send email, so sign-in codes and email alerts do not work.",
    link: { href: guide("sign-in"), label: "Email settings" },
  };
}

async function server(): Promise<SetupItem> {
  const db = await getDb();
  const row = await db
    .select({ count: count() })
    .from(schema.servers)
    .where(eq(schema.servers.status, "connected"))
    .get();
  const done = (row?.count ?? 0) > 0;
  return {
    id: "server",
    title: "Connected server",
    done,
    optional: false,
    detail: done
      ? "At least one server has passed its connection test."
      : "No server is connected yet, so there is nowhere to deploy to.",
    link: { href: "/connect", label: done ? "View the server page" : "Connect a server" },
  };
}

async function backups(): Promise<SetupItem | null> {
  // Egg can only back up a SQLite file on disk.
  const url = config().DATABASE_URL;
  if (!url.startsWith("file:") || url.startsWith("file::memory:")) return null;
  const status = await backupStatus();
  const done = status.enabled && !status.overdue;
  return {
    id: "backups",
    title: "Scheduled backups",
    done,
    optional: false,
    detail: !status.enabled
      ? "Egg's own backup schedule is off, and it cannot see backups you run yourself, such as from cron."
      : done
        ? "The last successful backup is recent enough for the schedule."
        : status.lastOkAt
          ? "The last successful backup is older than the schedule allows."
          : "The schedule is on, but no backup has succeeded yet.",
    link: { href: guide("backups"), label: "Backup settings" },
  };
}

// APP_SECRET has no item: Egg refuses to start with a short one, and whether it is backed up cannot be seen.
const CHECKS: Check[] = [signIn, https, signups, server, githubApp, email, backups];

/** What is and is not set up, in the order an operator would do it. Instance administrators only. */
export async function setupChecklist(userId: string): Promise<SetupItem[]> {
  if (!(await isInstanceAdmin(userId))) {
    throw new HttpError(403, "Only an instance administrator can see the set-up checklist.", "forbidden");
  }
  const items = await Promise.all(
    // A check that cannot run is left out rather than guessed.
    CHECKS.map(async (check) => {
      try {
        return await check();
      } catch {
        return null;
      }
    }),
  );
  return items.filter((item): item is SetupItem => item !== null);
}
