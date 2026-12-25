import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { checkTitle, runState, sizeText } from "@/lib/backup-view";

vi.mock("@/components/api", () => ({ api: vi.fn() }));

import { BackupsView, CheckResult, type BackupsData } from "@/components/admin-backups";

const now = Date.parse("2026-12-20T12:00:00.000Z");
const saved: BackupsData["runs"][number] = {
  id: "r1",
  startedAt: "2026-12-20T10:00:00.000Z",
  finishedAt: "2026-12-20T10:00:05.000Z",
  ok: true,
  remoteOk: true,
  file: "egg-20261220-100000.db.gz",
  bytes: 2 * 1024 * 1024,
  error: null,
  available: true,
  lastCheck: null,
  uploadedAt: null,
};
const status = { enabled: true, intervalHours: 24, lastOkAt: saved.finishedAt, lastFailureAt: null, overdue: false };
const offsite: BackupsData["offsite"] = { configured: false, problem: null, target: null, lastUploadAt: null, lastUploadFile: null };

const view = (data: BackupsData) =>
  renderToStaticMarkup(createElement(BackupsView, { data, now, running: false, onRun() {}, onCheck() {} }));

describe("runState", () => {
  it("tells saved, removed, failed, running and cut-off runs apart", () => {
    expect(runState(saved, now)).toBe("saved");
    expect(runState({ ...saved, available: false }, now)).toBe("removed");
    expect(runState({ ...saved, ok: false }, now)).toBe("failed");
    expect(runState({ ...saved, finishedAt: null, startedAt: "2026-12-20T11:59:00.000Z" }, now)).toBe("running");
    expect(runState({ ...saved, finishedAt: null }, now)).toBe("failed");
  });
});

describe("backup words", () => {
  it("states a failure as a failure, and passes unknown names through", () => {
    expect(checkTitle({ status: "pass", name: "sealed value" })).toMatch(/unlocks/);
    expect(checkTitle({ status: "fail", name: "sealed value" })).toMatch(/does not unlock/);
    expect(checkTitle({ status: "fail", name: "new test" })).toBe("new test");
    expect(sizeText(900)).toBe("900 B");
    expect(sizeText(saved.bytes)).toBe("2.0 MB");
  });
});

describe("BackupsView", () => {
  it("offers a check only for a file that is still there", () => {
    expect(view({ status, offsite, runs: [saved] })).toContain("Check backup");
    const gone = view({ status, offsite, runs: [{ ...saved, available: false }] });
    expect(gone).not.toContain("Check backup");
    expect(gone).toContain("File removed");
  });

  it("explains automatic backups only while they are off, and warns when one is overdue", () => {
    expect(view({ status, offsite, runs: [saved] })).not.toContain("BACKUP_SCHEDULE_HOURS");
    const off = view({ status: { ...status, enabled: false, intervalHours: null }, offsite, runs: [] });
    expect(off).toContain("BACKUP_SCHEDULE_HOURS=24");
    expect(off).toContain("No backups yet");
    expect(view({ status: { ...status, overdue: true }, offsite, runs: [saved] })).toContain("A backup is overdue");
  });

  it("says where copies go and when one last got there", () => {
    const off = view({ status, offsite, runs: [saved] });
    expect(off).toContain("Copies to S3 storage are not set up.");
    const on = view({
      status,
      offsite: { configured: true, problem: null, target: "s3.example.test/egg", lastUploadAt: saved.finishedAt, lastUploadFile: saved.file },
      runs: [{ ...saved, uploadedAt: saved.finishedAt }],
    });
    expect(on).toContain("s3.example.test/egg");
    expect(on).toContain("Last copy to S3:");
    expect(on).toContain("Copied to S3 on");
  });

  it("shows why the newest backup did not leave the server, and which settings are wrong", () => {
    const error = "S3 upload failed: S3 answered HTTP 403 (AccessDenied)";
    const failed = view({ status, offsite: { ...offsite, configured: true, target: "s3.example.test/egg" }, runs: [{ ...saved, remoteOk: false, error }] });
    expect(failed).toContain("The newest backup is only on this server");
    expect(failed).toContain("AccessDenied");
    expect(failed).toContain("Off-site copy failed");
    const broken = view({ status, offsite: { ...offsite, configured: true, problem: "Not set: BACKUP_S3_BUCKET" }, runs: [] });
    expect(broken).toContain("Not set: BACKUP_S3_BUCKET");
  });

  it("never offers a restore button, only the command to run with Egg stopped", () => {
    const html = view({ status, offsite, runs: [saved] });
    expect(html).toContain("deploy/restore.sh");
    expect(html).not.toMatch(/<button[^>]*>[^<]*Restore/);
  });
});

describe("CheckResult", () => {
  it("does not call a failed check a success", () => {
    const html = renderToStaticMarkup(
      createElement(CheckResult, {
        check: { ok: false, checkedAt: saved.startedAt, lines: [{ status: "fail", name: "integrity_check", detail: "2 problem line(s)" }] },
      })
    );
    expect(html).toContain("Do not rely on this backup");
    expect(html).toContain("The database reports damage.");
    expect(html).not.toContain("can be restored");
  });
});
