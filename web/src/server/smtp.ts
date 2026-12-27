import { connect as tcpConnect, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import type { Duplex } from "node:stream";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { audit } from "@/server/audit";
import { open, seal } from "@/server/crypto";
import { getDb, schema, withLockRetry } from "@/server/db";
import { HttpError } from "@/server/http";

const DEFAULT_ID = "default";
const PASSWORD_CONTEXT = "smtp:default";
const CONNECT_TIMEOUT_MS = 10_000;
const COMMAND_TIMEOUT_MS = 30_000;

export const smtpSettingsInput = z.object({
  host: z.string().trim().min(1).max(255),
  port: z.number().int().min(1).max(65_535),
  username: z.string().trim().min(1).max(255).nullable(),
  password: z.string().min(1).max(4096).optional(),
  fromAddress: z.string().trim().email().max(320),
  secure: z.boolean(),
}).strict();

/** Safe instance SMTP settings. The password itself is never part of this type. */
export type SmtpSettings = {
  host: string;
  port: number;
  username: string | null;
  fromAddress: string;
  secure: boolean;
  hasPassword: boolean;
};

export type SmtpErrorCode =
  | "smtp_not_configured"
  | "smtp_configuration_invalid"
  | "smtp_auth_failed"
  | "smtp_tls_required"
  | "smtp_timeout"
  | "smtp_connect_failed"
  | "smtp_protocol_failed"
  | "smtp_rejected"
  | "smtp_invalid_message";

export class SmtpSendError extends Error {
  constructor(readonly code: SmtpErrorCode) {
    super(code);
    this.name = "SmtpSendError";
  }
}

type SocketStream = Duplex & { destroy(error?: Error): unknown };

export type SmtpClientDeps = {
  /** Test seam; production connections use TCP or implicit TLS. */
  connect?: (settings: Pick<SmtpSettings, "host" | "port" | "secure">) => Promise<Duplex>;
  /** Test seam; production upgrades the established TCP stream with TLS. */
  upgradeTls?: (socket: Duplex, host: string) => Promise<Duplex>;
  /** Injectable only to keep timeout tests short. Production uses 30 seconds. */
  commandTimeoutMs?: number;
};

function safeSettings(row: typeof schema.smtpSettings.$inferSelect): SmtpSettings {
  return {
    host: row.host,
    port: row.port,
    username: row.username,
    fromAddress: row.fromAddress,
    secure: row.secure,
    hasPassword: row.passwordEnc !== null,
  };
}

/** Read the stored settings without exposing either the sealed or plain password. */
export async function getSmtpSettings(): Promise<SmtpSettings | null> {
  const db = await getDb();
  const row = await db.select().from(schema.smtpSettings).where(eq(schema.smtpSettings.id, DEFAULT_ID)).get();
  return row ? safeSettings(row) : null;
}

/** Save the single instance configuration. An omitted password keeps the existing sealed value,
 *  but never for another host: that would send it to a server it was not given for. */
export async function saveSmtpSettings(raw: unknown, actorId: string | null = null): Promise<SmtpSettings> {
  const input = smtpSettingsInput.parse(raw);
  const db = await getDb();
  const current = await db
    .select({ passwordEnc: schema.smtpSettings.passwordEnc, host: schema.smtpSettings.host })
    .from(schema.smtpSettings)
    .where(eq(schema.smtpSettings.id, DEFAULT_ID))
    .get();
  const moved = current !== undefined && current.host.toLowerCase() !== input.host.toLowerCase();
  if (moved && input.password === undefined && current.passwordEnc !== null && input.username !== null) {
    throw new HttpError(400, "Send the password again when you change the SMTP host.", "validation");
  }
  const passwordEnc = input.password === undefined
    ? (moved ? null : current?.passwordEnc ?? null)
    : seal(input.password, PASSWORD_CONTEXT);
  const now = new Date();
  await withLockRetry(() =>
    db.insert(schema.smtpSettings).values({
      id: DEFAULT_ID,
      host: input.host,
      port: input.port,
      username: input.username,
      passwordEnc,
      fromAddress: input.fromAddress,
      secure: input.secure,
      updatedAt: now,
    }).onConflictDoUpdate({
      target: schema.smtpSettings.id,
      set: {
        host: input.host,
        port: input.port,
        username: input.username,
        passwordEnc,
        fromAddress: input.fromAddress,
        secure: input.secure,
        updatedAt: now,
      },
    })
  );
  await audit(actorId, "smtp.update", "smtp", {
    host: input.host,
    port: input.port,
    secure: input.secure,
    passwordChanged: input.password !== undefined,
  }, { level: "instance" });
  return {
    host: input.host,
    port: input.port,
    username: input.username,
    fromAddress: input.fromAddress,
    secure: input.secure,
    hasPassword: passwordEnc !== null,
  };
}

type SmtpReply = { code: number; lines: string[] };
type ReplyWaiter = {
  resolve: (reply: SmtpReply) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

class SmtpChannel {
  private socket: SocketStream;
  private buffer = "";
  private replyLines: string[] = [];
  private replies: SmtpReply[] = [];
  private waiters: ReplyWaiter[] = [];
  private failure: SmtpSendError | null = null;
  private dataListener = (chunk: Buffer) => this.readData(chunk);
  private errorListener = () => this.fail(new SmtpSendError("smtp_connect_failed"));
  private endListener = () => this.fail(new SmtpSendError("smtp_connect_failed"));
  private closeListener = () => this.fail(new SmtpSendError("smtp_connect_failed"));

  constructor(socket: Duplex) {
    this.socket = socket as SocketStream;
    this.listen(this.socket);
  }

  private listen(socket: SocketStream) {
    socket.on("data", this.dataListener);
    socket.on("error", this.errorListener);
    socket.on("end", this.endListener);
    socket.on("close", this.closeListener);
  }

  replaceSocket(socket: Duplex) {
    this.detachSocket();
    this.buffer = "";
    this.replyLines = [];
    this.socket = socket as SocketStream;
    this.listen(this.socket);
  }

  detachSocket(): SocketStream {
    this.socket.removeListener("data", this.dataListener);
    this.socket.removeListener("error", this.errorListener);
    this.socket.removeListener("end", this.endListener);
    this.socket.removeListener("close", this.closeListener);
    return this.socket;
  }

  sendData(data: string, timeoutMs: number): Promise<SmtpReply> {
    const responsePromise = this.readReply(timeoutMs);
    try {
      this.socket.write(data);
    } catch {
      this.fail(new SmtpSendError("smtp_connect_failed"));
    }
    return responsePromise;
  }

  private readData(chunk: Buffer) {
    this.buffer += chunk.toString("utf8");
    for (;;) {
      const end = this.buffer.indexOf("\r\n");
      if (end < 0) return;
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 2);
      const match = /^(\d{3})([- ])/.exec(line);
      if (!match) {
        this.fail(new SmtpSendError("smtp_protocol_failed"));
        return;
      }
      this.replyLines.push(line);
      if (match[2] === " ") {
        const reply = { code: Number(match[1]), lines: this.replyLines };
        this.replyLines = [];
        const waiter = this.waiters.shift();
        if (waiter) {
          clearTimeout(waiter.timer);
          waiter.resolve(reply);
        } else {
          this.replies.push(reply);
        }
      }
    }
  }

  private fail(error: SmtpSendError) {
    if (this.failure) return;
    this.failure = error;
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  readReply(timeoutMs: number): Promise<SmtpReply> {
    const ready = this.replies.shift();
    if (ready) return Promise.resolve(ready);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const waiter: ReplyWaiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((item) => item !== waiter);
          reject(new SmtpSendError("smtp_timeout"));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  async command(line: string, expectedMajor: 2 | 3, timeoutMs: number, failureCode: SmtpErrorCode = "smtp_rejected") {
    const replyPromise = this.readReply(timeoutMs);
    try {
      this.socket.write(`${line}\r\n`);
    } catch {
      this.fail(new SmtpSendError("smtp_connect_failed"));
    }
    const reply = await replyPromise;
    if (Math.floor(reply.code / 100) !== expectedMajor) throw new SmtpSendError(failureCode);
    return reply;
  }

  close() {
    const socket = this.detachSocket();
    this.fail(new SmtpSendError("smtp_connect_failed"));
    socket.destroy();
  }
}

function connectSocket(host: string, port: number, secure: boolean): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const socket: Socket | TLSSocket = secure
      ? tlsConnect({ host, port, servername: host })
      : tcpConnect({ host, port });
    const event = secure ? "secureConnect" : "connect";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new SmtpSendError("smtp_timeout"));
    }, CONNECT_TIMEOUT_MS);
    const onConnect = () => {
      clearTimeout(timer);
      socket.removeListener("error", onError);
      resolve(socket);
    };
    const onError = () => {
      clearTimeout(timer);
      socket.removeListener(event, onConnect);
      reject(new SmtpSendError("smtp_connect_failed"));
    };
    socket.once(event, onConnect);
    socket.once("error", onError);
  });
}

function upgradeSocket(socket: Duplex, host: string): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const upgraded = tlsConnect({ socket: socket as Socket, servername: host });
    const timer = setTimeout(() => {
      upgraded.destroy();
      reject(new SmtpSendError("smtp_timeout"));
    }, CONNECT_TIMEOUT_MS);
    const onSecure = () => {
      clearTimeout(timer);
      upgraded.removeListener("error", onError);
      resolve(upgraded);
    };
    const onError = () => {
      clearTimeout(timer);
      upgraded.removeListener("secureConnect", onSecure);
      reject(new SmtpSendError("smtp_connect_failed"));
    };
    upgraded.once("secureConnect", onSecure);
    upgraded.once("error", onError);
  });
}

async function passwordForDelivery(): Promise<string | null> {
  const db = await getDb();
  const row = await db
    .select({ passwordEnc: schema.smtpSettings.passwordEnc })
    .from(schema.smtpSettings)
    .where(eq(schema.smtpSettings.id, DEFAULT_ID))
    .get();
  if (!row) throw new SmtpSendError("smtp_not_configured");
  if (row.passwordEnc === null) return null;
  try {
    return open(row.passwordEnc, PASSWORD_CONTEXT);
  } catch {
    throw new SmtpSendError("smtp_configuration_invalid");
  }
}

function mailbox(raw: string): string {
  if (!z.string().email().safeParse(raw).success || /[\r\n<>]/.test(raw)) {
    throw new SmtpSendError("smtp_invalid_message");
  }
  return raw;
}

function safeHeader(raw: string): string {
  if (/[\r\n\0]/.test(raw)) throw new SmtpSendError("smtp_invalid_message");
  return raw;
}

function encodeSubject(subject: string): string {
  const safe = safeHeader(subject);
  if (/^[\x20-\x7e]*$/.test(safe)) return safe;
  return `=?UTF-8?B?${Buffer.from(safe, "utf8").toString("base64")}?=`;
}

function smtpText(text: string): string {
  const normalized = text.replace(/\r\n|\r|\n/g, "\r\n");
  return normalized.replace(/(^|\r\n)\./g, "$1..");
}

function extensions(reply: SmtpReply): Set<string> {
  return new Set(reply.lines.map((line) => line.slice(4).trim().split(/\s+/, 1)[0]?.toUpperCase()).filter(Boolean) as string[]);
}

function withTimeout<T extends Duplex>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      done = true;
      reject(new SmtpSendError("smtp_timeout"));
    }, timeoutMs);
    promise.then((value) => {
      if (done) {
        value.destroy();
        return;
      }
      done = true;
      clearTimeout(timer);
      resolve(value);
    }, () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(new SmtpSendError("smtp_connect_failed"));
    });
  });
}

/** Send one plain-text message. One call accepts exactly one recipient. */
export async function sendMail(
  settings: SmtpSettings,
  to: string,
  subject: string,
  text: string,
  deps: SmtpClientDeps = {}
): Promise<void> {
  const recipient = mailbox(to);
  const sender = mailbox(settings.fromAddress);
  const encodedSubject = encodeSubject(subject);
  const password = await passwordForDelivery();
  if (settings.username && password === null) throw new SmtpSendError("smtp_auth_failed");

  const connectionSettings = { host: settings.host, port: settings.port, secure: settings.secure };
  const socket = deps.connect
    ? await withTimeout(deps.connect(connectionSettings), CONNECT_TIMEOUT_MS)
    : await connectSocket(settings.host, settings.port, settings.secure);
  const channel = new SmtpChannel(socket);
  const commandTimeout = deps.commandTimeoutMs ?? COMMAND_TIMEOUT_MS;
  try {
    const greeting = await channel.readReply(commandTimeout);
    if (Math.floor(greeting.code / 100) !== 2) throw new SmtpSendError("smtp_rejected");

    const ehlo = await channel.command("EHLO localhost", 2, commandTimeout);
    const startTls = !settings.secure && extensions(ehlo).has("STARTTLS");
    // Also refused when STARTTLS was stripped on the way: AUTH PLAIN is the password in readable form.
    if (settings.username && !settings.secure && !startTls) throw new SmtpSendError("smtp_tls_required");
    if (startTls) {
      await channel.command("STARTTLS", 2, commandTimeout);
      const plainSocket = channel.detachSocket();
      const upgraded = deps.upgradeTls
        ? await withTimeout(deps.upgradeTls(plainSocket, settings.host), CONNECT_TIMEOUT_MS)
        : await upgradeSocket(plainSocket, settings.host);
      channel.replaceSocket(upgraded);
      await channel.command("EHLO localhost", 2, commandTimeout);
    }

    if (settings.username) {
      if (password === null) throw new SmtpSendError("smtp_auth_failed");
      const credentials = Buffer.from(`\0${settings.username}\0${password}`, "utf8").toString("base64");
      await channel.command(`AUTH PLAIN ${credentials}`, 2, commandTimeout, "smtp_auth_failed");
    }

    await channel.command(`MAIL FROM:<${sender}>`, 2, commandTimeout);
    await channel.command(`RCPT TO:<${recipient}>`, 2, commandTimeout);
    await channel.command("DATA", 3, commandTimeout);
    const content = smtpText(text);
    const message = [
      `From: <${sender}>`,
      `To: <${recipient}>`,
      `Subject: ${encodedSubject}`,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: 8bit",
      "",
      content,
      ".",
      "",
    ].join("\r\n");
    const accepted = await channel.sendData(message, commandTimeout);
    if (Math.floor(accepted.code / 100) !== 2) throw new SmtpSendError("smtp_rejected");
    // The mail is accepted by now. A goodbye that goes wrong must not make it look unsent.
    await channel.command("QUIT", 2, commandTimeout).catch(() => {});
  } catch (error) {
    if (error instanceof SmtpSendError) throw error;
    throw new SmtpSendError("smtp_connect_failed");
  } finally {
    channel.close();
  }
}
