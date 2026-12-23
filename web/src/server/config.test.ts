import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config, emailCodeSigninEnabled, isLoopbackHost, localModeEnabled, resetConfigForTests, signInMethods } from "@/server/config";

function env(vars: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) vi.stubEnv(k, undefined as unknown as string);
    else vi.stubEnv(k, v);
  }
  resetConfigForTests();
}

beforeEach(() => env({ LOCAL_MODE: undefined, LOCAL_MODE_ALLOW_REMOTE: undefined, LOCAL_MODE_SECRET: "test-local-mode-secret-test-local-mode-secret", METRICS_TOKEN: undefined }));
afterEach(() => {
  vi.unstubAllEnvs();
  resetConfigForTests();
});

describe("local mode defaults", () => {
  it("is off when LOCAL_MODE is not set", () => {
    expect(config().LOCAL_MODE).toBe(false);
    expect(localModeEnabled()).toBe(false);
  });

  it("does not allow a remote address unless asked", () => {
    expect(config().LOCAL_MODE_ALLOW_REMOTE).toBe(false);
  });

  it("is off for any value other than 1 or true", () => {
    env({ LOCAL_MODE: "0" });
    expect(config().LOCAL_MODE).toBe(false);
  });

  it("is not turned on by the development switch", () => {
    env({ DEV_LOGIN: "1" });
    expect(localModeEnabled()).toBe(false);
  });

  it("turns on with 1 or true on localhost", () => {
    env({ LOCAL_MODE: "1", APP_URL: "http://localhost:3000" });
    expect(localModeEnabled()).toBe(true);
    env({ LOCAL_MODE: "true", APP_URL: "http://localhost:3000" });
    expect(localModeEnabled()).toBe(true);
  });

  it("normalizes case and whitespace the same way as the rate-limit path", () => {
    env({ LOCAL_MODE: " TRUE ", APP_URL: "http://localhost:3000" });
    expect(config().LOCAL_MODE).toBe(true);
    expect(localModeEnabled()).toBe(true);
    env({ LOCAL_MODE: " 0 " });
    expect(config().LOCAL_MODE).toBe(false);
  });

  it("requires a separate local sign-in secret before enabling local mode", () => {
    env({ LOCAL_MODE: "1", APP_URL: "http://localhost:3000", LOCAL_MODE_SECRET: undefined });
    expect(() => config()).toThrow(/LOCAL_MODE_SECRET/);
  });
});

describe("local mode refusal rules", () => {
  it.each(["http://localhost:3000", "http://127.0.0.1:4000", "http://127.1.2.3", "http://[::1]:3000"])(
    "accepts %s",
    (url) => {
      env({ LOCAL_MODE: "1", APP_URL: url });
      expect(() => config()).not.toThrow();
    }
  );

  it.each(["https://egg.example.com", "http://192.168.1.20:3000", "http://0.0.0.0:3000", "http://localhost.evil.com"])(
    "refuses %s",
    (url) => {
      env({ LOCAL_MODE: "1", APP_URL: url });
      expect(() => config()).toThrow(/LOCAL_MODE_ALLOW_REMOTE/);
    }
  );

  it("allows a remote address with the explicit override", () => {
    env({ LOCAL_MODE: "1", LOCAL_MODE_ALLOW_REMOTE: "1", APP_URL: "https://egg.example.com" });
    expect(localModeEnabled()).toBe(true);
  });

  it("ignores the override when local mode is off", () => {
    env({ LOCAL_MODE_ALLOW_REMOTE: "1", APP_URL: "https://egg.example.com" });
    expect(localModeEnabled()).toBe(false);
  });

  it("does not complain about a remote address when local mode is off", () => {
    env({ APP_URL: "https://egg.example.com" });
    expect(() => config()).not.toThrow();
  });
});

describe("isLoopbackHost", () => {
  it.each(["localhost", "LOCALHOST", "127.0.0.1", "[::1]", "::1"])("is true for %s", (h) => {
    expect(isLoopbackHost(h)).toBe(true);
  });
  it.each([
    "example.com",
    "10.0.0.1",
    "0.0.0.0",
    "localhost.evil.com",
    "127.0.0.1.evil.com",
    "127.999.999.999",
    "127.0.0.01",
    "",
  ])("is false for %s", (h) => {
    expect(isLoopbackHost(h)).toBe(false);
  });
});

describe("signup mode configuration", () => {
  it("accepts invite_only as a signup mode", () => {
    env({ SIGNUP_MODE: "invite_only" });
    expect(config().SIGNUP_MODE).toBe("invite_only");
  });
});

describe("webhook configuration", () => {
  it("treats a blank email webhook secret as unset", () => {
    env({ EMAIL_WEBHOOK_SECRET: "   " });
    expect(config().EMAIL_WEBHOOK_SECRET).toBeUndefined();
  });

  it("requires at least 16 characters for the email webhook secret", () => {
    env({ EMAIL_WEBHOOK_SECRET: "x".repeat(15) });
    expect(() => config()).toThrow(/EMAIL_WEBHOOK_SECRET.*16/);
    env({ EMAIL_WEBHOOK_SECRET: "x".repeat(16) });
    expect(config().EMAIL_WEBHOOK_SECRET).toBe("x".repeat(16));
  });

  it("requires at least 16 characters for the security event webhook secret, and treats blank as unset", () => {
    env({ SECURITY_EVENT_WEBHOOK_SECRET: "   " });
    expect(config().SECURITY_EVENT_WEBHOOK_SECRET).toBeUndefined();
    env({ SECURITY_EVENT_WEBHOOK_SECRET: "x".repeat(15) });
    expect(() => config()).toThrow(/SECURITY_EVENT_WEBHOOK_SECRET.*16/);
    env({ SECURITY_EVENT_WEBHOOK_SECRET: "x".repeat(16) });
    expect(config().SECURITY_EVENT_WEBHOOK_SECRET).toBe("x".repeat(16));
  });

  it("accepts an optional security event webhook URL", () => {
    env({ SECURITY_EVENT_WEBHOOK_URL: "https://events.example.test/egg" });
    expect(config().SECURITY_EVENT_WEBHOOK_URL).toBe("https://events.example.test/egg");
    env({ SECURITY_EVENT_WEBHOOK_URL: undefined });
    expect(config().SECURITY_EVENT_WEBHOOK_URL).toBeUndefined();
  });
});

describe("metrics configuration", () => {
  it("treats a blank token as disabled and requires at least 24 characters when set", () => {
    env({ METRICS_TOKEN: "   " });
    expect(config().METRICS_TOKEN).toBeUndefined();
    env({ METRICS_TOKEN: "x".repeat(23) });
    expect(() => config()).toThrow(/METRICS_TOKEN.*24 characters/);
    env({ METRICS_TOKEN: "x".repeat(24) });
    expect(config().METRICS_TOKEN).toBe("x".repeat(24));
  });
});

describe("email code sign-in flag", () => {
  it("is off unless EMAIL_CODE_SIGNIN is 1 or true", () => {
    env({ EMAIL_CODE_SIGNIN: undefined });
    expect(config().EMAIL_CODE_SIGNIN).toBe(false);
    expect(emailCodeSigninEnabled()).toBe(false);
    expect(signInMethods().emailCode).toBe(false);
    env({ EMAIL_CODE_SIGNIN: "0" });
    expect(emailCodeSigninEnabled()).toBe(false);
  });

  it("turns on with 1 or true, and is listed as a sign-in method", () => {
    env({ EMAIL_CODE_SIGNIN: "1" });
    expect(emailCodeSigninEnabled()).toBe(true);
    expect(signInMethods().emailCode).toBe(true);
    env({ EMAIL_CODE_SIGNIN: " TRUE " });
    expect(emailCodeSigninEnabled()).toBe(true);
  });

  it("refuses any other value", () => {
    env({ EMAIL_CODE_SIGNIN: "yes" });
    expect(() => config()).toThrow(/EMAIL_CODE_SIGNIN/);
  });
});

describe("backup configuration", () => {
  it("leaves scheduled backups off for missing or blank schedules and defaults retention to 14", () => {
    env({ BACKUP_SCHEDULE_HOURS: undefined, BACKUP_DIR: "   ", BACKUP_KEEP: "", BACKUP_REMOTE_HOOK: " " });
    expect(config().BACKUP_SCHEDULE_HOURS).toBeUndefined();
    expect(config().BACKUP_DIR).toBeUndefined();
    expect(config().BACKUP_KEEP).toBe(14);
    expect(config().BACKUP_REMOTE_HOOK).toBeUndefined();
  });

  it("accepts schedule boundaries and a configured directory, retention and hook", () => {
    env({ BACKUP_SCHEDULE_HOURS: "168", BACKUP_DIR: "./private/backups", BACKUP_KEEP: "3", BACKUP_REMOTE_HOOK: "./deploy/backup-hook" });
    expect(config()).toMatchObject({
      BACKUP_SCHEDULE_HOURS: 168,
      BACKUP_DIR: "./private/backups",
      BACKUP_KEEP: 3,
      BACKUP_REMOTE_HOOK: "./deploy/backup-hook",
    });
    env({ BACKUP_SCHEDULE_HOURS: "1" });
    expect(config().BACKUP_SCHEDULE_HOURS).toBe(1);
  });

  it("rejects out-of-range schedules, non-positive retention and quoted backup paths", () => {
    env({ BACKUP_SCHEDULE_HOURS: "0" });
    expect(() => config()).toThrow(/BACKUP_SCHEDULE_HOURS/);
    env({ BACKUP_SCHEDULE_HOURS: "169" });
    expect(() => config()).toThrow(/BACKUP_SCHEDULE_HOURS/);
    env({ BACKUP_SCHEDULE_HOURS: "1.5" });
    expect(() => config()).toThrow(/BACKUP_SCHEDULE_HOURS/);
    env({ BACKUP_SCHEDULE_HOURS: undefined, BACKUP_KEEP: "0" });
    expect(() => config()).toThrow(/BACKUP_KEEP/);
    env({ BACKUP_KEEP: "14", BACKUP_DIR: "./a'b" });
    expect(() => config()).toThrow(/BACKUP_DIR/);
  });
});

describe("session policy configuration", () => {
  it("keeps the 30 day default and treats blank optional settings as unset", () => {
    env({ SESSION_MAX_DAYS: "", SESSION_IDLE_HOURS: "   ", SESSION_MAX_PER_USER: "" });
    expect(config()).toMatchObject({
      SESSION_MAX_DAYS: 30,
      SESSION_IDLE_HOURS: undefined,
      SESSION_MAX_PER_USER: undefined,
    });
  });

  it("accepts the configured range boundaries", () => {
    env({ SESSION_MAX_DAYS: "90", SESSION_IDLE_HOURS: "1", SESSION_MAX_PER_USER: "100" });
    expect(config()).toMatchObject({
      SESSION_MAX_DAYS: 90,
      SESSION_IDLE_HOURS: 1,
      SESSION_MAX_PER_USER: 100,
    });
  });

  it.each([
    ["SESSION_MAX_DAYS", "0"],
    ["SESSION_MAX_DAYS", "91"],
    ["SESSION_MAX_DAYS", "1.5"],
    ["SESSION_IDLE_HOURS", "0"],
    ["SESSION_IDLE_HOURS", "2161"],
    ["SESSION_IDLE_HOURS", "1.5"],
    ["SESSION_MAX_PER_USER", "0"],
    ["SESSION_MAX_PER_USER", "101"],
    ["SESSION_MAX_PER_USER", "2.5"],
  ])("rejects %s=%s", (name, value) => {
    env({ [name]: value });
    expect(() => config()).toThrow(new RegExp(name));
  });
});
