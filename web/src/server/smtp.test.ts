import { Duplex } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { apiGetSmtpSettings, apiSaveSmtpSettings } from "@/server/api-v1-smtp";
import type { Principal } from "@/server/api-tokens";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import {
  createNotificationDestination,
  destinationInput,
  notifyDestinations,
  setProjectNotificationDestination,
} from "@/server/notify";
import { createProject } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";
import { getSmtpSettings, saveSmtpSettings, sendMail, SmtpSendError, type SmtpSettings } from "@/server/smtp";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let userId: string;
let project: Awaited<ReturnType<typeof createProject>>;
const ADMIN_ID = "smtp-admin-id";
const previousAdminId = process.env.SECURITY_REPORT_ADMIN_ID;

const settingsInput = {
  host: "smtp.example.test",
  port: 587,
  username: "mailer@example.test",
  password: "smtp-secret-for-test",
  fromAddress: "deploys@example.test",
  secure: true,
};

beforeAll(async () => {
  ctx = await useFreshDb();
  process.env.SECURITY_REPORT_ADMIN_ID = ADMIN_ID;
  userId = (await upsertUser({ id: "smtp-user", name: "SMTP User", email: null, slackId: null })).id;
  const serverId = (await createServer(userId, "smtp-user")).id;
  project = await createProject(userId, {
    serverId,
    name: "SMTP Test Project",
    port: 3011,
    repoUrl: "https://github.com/example/smtp-test",
    runtime: "node",
    startCommand: "node server.js",
  });
});

afterAll(async () => {
  if (previousAdminId === undefined) delete process.env.SECURITY_REPORT_ADMIN_ID;
  else process.env.SECURITY_REPORT_ADMIN_ID = previousAdminId;
  await ctx.cleanup();
});

beforeEach(async () => {
  await ctx.db.delete(schema.projectNotificationRoutes);
  await ctx.db.delete(schema.notificationDeliveries);
  await ctx.db.delete(schema.notificationDestinations).where(eq(schema.notificationDestinations.userId, userId));
  await ctx.db.delete(schema.smtpSettings);
});

function principal(userId: string): Principal {
  return { userId, tokenId: "smtp-test-token", scopes: ["activity:read", "projects:write"] };
}

type MockOptions = { startTls?: boolean; authFailure?: boolean; greeting?: boolean; quitFailure?: boolean };

function mockSmtp(options: MockOptions = {}) {
  let commandBuffer = "";
  let inData = false;
  let capturedData = "";
  const commands: string[] = [];
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      const value = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      let response: string | null = null;
      if (inData) {
        capturedData += value;
        if (capturedData.endsWith("\r\n.\r\n")) {
          inData = false;
          response = "250 message accepted\r\n";
        }
      } else {
        commandBuffer += value;
        for (;;) {
          const end = commandBuffer.indexOf("\r\n");
          if (end < 0) break;
          const line = commandBuffer.slice(0, end);
          commandBuffer = commandBuffer.slice(end + 2);
          commands.push(line);
          if (line.startsWith("EHLO ")) {
            response = options.startTls
              ? "250-localhost\r\n250-STARTTLS\r\n250 AUTH PLAIN\r\n"
              : "250-localhost\r\n250 AUTH PLAIN\r\n";
          } else if (line === "STARTTLS") {
            response = "220 begin TLS\r\n";
          } else if (line.startsWith("AUTH PLAIN ")) {
            response = options.authFailure ? "535 bad credentials\r\n" : "235 authenticated\r\n";
          } else if (line.startsWith("MAIL FROM:") || line.startsWith("RCPT TO:")) {
            response = "250 accepted\r\n";
          } else if (line === "DATA") {
            inData = true;
            response = "354 send message\r\n";
          } else if (line === "QUIT") {
            response = options.quitFailure ? "421 closing\r\n" : "221 goodbye\r\n";
          } else {
            response = "500 unexpected command\r\n";
          }
        }
      }
      callback();
      if (response) reply(response);
    },
  });
  const reply = (value: string) => queueMicrotask(() => socket.push(Buffer.from(value, "utf8")));
  if (options.greeting !== false) reply("220 mock SMTP ready\r\n");
  return {
    socket,
    commands,
    get capturedData() { return capturedData; },
  };
}

async function configuredSettings(input = settingsInput): Promise<SmtpSettings> {
  await saveSmtpSettings(input);
  const settings = await getSmtpSettings();
  if (!settings) throw new Error("SMTP settings were not saved.");
  return settings;
}

describe("SMTP settings", () => {
  it("keeps passwords sealed and preserves an omitted password on PUT", async () => {
    const admin = principal(ADMIN_ID);
    await expect(apiGetSmtpSettings(admin)).resolves.toEqual({ settings: null });
    await expect(apiGetSmtpSettings(principal(userId))).rejects.toMatchObject({ status: 403 });

    const first = await apiSaveSmtpSettings(admin, settingsInput);
    expect(first.settings).toEqual({
      host: settingsInput.host,
      port: settingsInput.port,
      username: settingsInput.username,
      fromAddress: settingsInput.fromAddress,
      secure: true,
      hasPassword: true,
    });
    expect(JSON.stringify(first)).not.toContain(settingsInput.password);
    expect(first.settings).not.toHaveProperty("password");
    const stored = await ctx.db.select().from(schema.smtpSettings).where(eq(schema.smtpSettings.id, "default")).get();
    expect(stored?.passwordEnc).toBeTruthy();
    expect(stored?.passwordEnc).not.toContain(settingsInput.password);

    const withoutPassword = Object.fromEntries(
      Object.entries(settingsInput).filter(([key]) => key !== "password")
    ) as Omit<typeof settingsInput, "password">;
    const second = await apiSaveSmtpSettings(admin, withoutPassword);
    const afterUpdate = await ctx.db.select().from(schema.smtpSettings).where(eq(schema.smtpSettings.id, "default")).get();
    expect(afterUpdate?.passwordEnc).toBe(stored?.passwordEnc);
    expect(second.settings?.hasPassword).toBe(true);
    expect(JSON.stringify(await apiGetSmtpSettings(admin))).not.toContain(settingsInput.password);
  });
});

describe("changing the SMTP host", () => {
  const withoutPassword = { ...settingsInput, password: undefined };

  it("never carries the saved password to another server", async () => {
    await saveSmtpSettings(settingsInput);
    await expect(saveSmtpSettings({ ...withoutPassword, host: "attacker.example" })).rejects.toMatchObject({ status: 400 });
    expect((await getSmtpSettings())?.host).toBe(settingsInput.host);
    // Without a username no password is needed, and the old one is dropped.
    expect((await saveSmtpSettings({ ...withoutPassword, host: "relay.example", username: null })).hasPassword).toBe(false);
  });
});

describe("email notification destinations", () => {
  it("accepts one mailto recipient and rejects a bare email address", () => {
    expect(destinationInput.safeParse({ name: "Builds", kind: "email", url: "mailto:builds@example.test" }).success).toBe(true);
    expect(destinationInput.safeParse({ name: "Builds", kind: "email", url: "builds@example.test" }).success).toBe(false);
  });

  it("sends the plain-text message and records a success or failure without throwing", async () => {
    const settings = await configuredSettings();
    const destination = await createNotificationDestination(userId, {
      name: "Build inbox",
      kind: "email",
      url: "mailto:builds@example.test",
    });
    await setProjectNotificationDestination(userId, project.id, destination.id, { events: ["deployments"] });
    const message = { title: "Build ready", detail: "main: release complete", link: "https://egg.example/projects/test" };
    const send = vi.fn(async (_settings: SmtpSettings, _to: string, _subject: string, _text: string) => {});

    await notifyDestinations(project, "deployments", "deployment.succeeded", message, fetch, { sendMail: send });
    expect(send).toHaveBeenCalledWith(
      settings,
      "builds@example.test",
      message.title,
      `${message.title}\n${message.detail}\n${message.link}`
    );
    const delivery = await ctx.db.select().from(schema.notificationDeliveries)
      .where(eq(schema.notificationDeliveries.destinationId, destination.id)).get();
    expect(delivery).toMatchObject({ status: "success", attempts: 1, lastErrorCode: null });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fail = vi.fn(async () => { throw new SmtpSendError("smtp_auth_failed"); });
    await expect(notifyDestinations(project, "deployments", "deployment.failed", message, fetch, { sendMail: fail })).resolves.toBeUndefined();
    warn.mockRestore();
    const deliveries = await ctx.db.select().from(schema.notificationDeliveries)
      .where(eq(schema.notificationDeliveries.destinationId, destination.id));
    expect(deliveries).toHaveLength(2);
    expect(deliveries).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "failed", attempts: 1, lastErrorCode: "smtp_auth_failed" }),
    ]));
  });
});

describe("SMTP protocol", () => {
  it("sends AUTH PLAIN, one recipient, a plain-text message and QUIT", async () => {
    const settings = await configuredSettings();
    const mock = mockSmtp();
    await sendMail(settings, "builds@example.test", "Deployment ready", "It is live.", {
      connect: async () => mock.socket,
    });
    const auth = `AUTH PLAIN ${Buffer.from(`\0${settingsInput.username}\0${settingsInput.password}`).toString("base64")}`;
    expect(mock.commands).toEqual([
      "EHLO localhost",
      auth,
      "MAIL FROM:<deploys@example.test>",
      "RCPT TO:<builds@example.test>",
      "DATA",
      "QUIT",
    ]);
    expect(mock.capturedData).toContain("Subject: Deployment ready\r\n");
    expect(mock.capturedData).toContain("It is live.\r\n.\r\n");
  });

  it("upgrades a plain connection with STARTTLS when advertised", async () => {
    const settings = await configuredSettings({ ...settingsInput, secure: false });
    const plain = mockSmtp({ startTls: true });
    const secured = mockSmtp({ greeting: false });
    const upgradeTls = vi.fn(async () => secured.socket);
    await sendMail(settings, "builds@example.test", "TLS", "Protected message", {
      connect: async () => plain.socket,
      upgradeTls,
    });
    expect(plain.commands).toEqual(["EHLO localhost", "STARTTLS"]);
    expect(upgradeTls).toHaveBeenCalledOnce();
    expect(secured.commands[0]).toBe("EHLO localhost");
    expect(secured.commands.at(-1)).toBe("QUIT");
  });

  it("fails authentication without sending the message", async () => {
    const settings = await configuredSettings();
    const mock = mockSmtp({ authFailure: true });
    await expect(sendMail(settings, "builds@example.test", "No", "Do not send", {
      connect: async () => mock.socket,
    })).rejects.toMatchObject({ code: "smtp_auth_failed" });
    expect(mock.commands.some((command) => command.startsWith("MAIL FROM:"))).toBe(false);
  });

  it("does not send the password over a connection that is not encrypted", async () => {
    const settings = await configuredSettings({ ...settingsInput, secure: false });
    const mock = mockSmtp();
    await expect(sendMail(settings, "builds@example.test", "No", "Do not send", {
      connect: async () => mock.socket,
    })).rejects.toMatchObject({ code: "smtp_tls_required" });
    expect(mock.commands).toEqual(["EHLO localhost"]);
  });

  it("counts an accepted message as sent when the goodbye fails", async () => {
    const settings = await configuredSettings();
    const mock = mockSmtp({ quitFailure: true });
    await expect(sendMail(settings, "builds@example.test", "Sent", "Accepted", {
      connect: async () => mock.socket,
    })).resolves.toBeUndefined();
  });

  it("dot-stuffs lines beginning with dots", async () => {
    const settings = await configuredSettings();
    const mock = mockSmtp();
    await sendMail(settings, "builds@example.test", "Dots", "first\n.leading\n.\n..two", {
      connect: async () => mock.socket,
    });
    expect(mock.capturedData).toContain("first\r\n..leading\r\n..\r\n...two\r\n.\r\n");
  });

  it("times out while waiting for the SMTP greeting", async () => {
    const settings = await configuredSettings();
    const mock = mockSmtp({ greeting: false });
    await expect(sendMail(settings, "builds@example.test", "Timeout", "No response", {
      connect: async () => mock.socket,
      commandTimeoutMs: 5,
    })).rejects.toMatchObject({ code: "smtp_timeout" });
  });
});
