import { describe, expect, it } from "vitest";
import { diagnoseCrashLoop } from "./crash-diagnosis";

describe("diagnoseCrashLoop", () => {
  it.each([
    { lines: ["starting", "Traceback (most recent call last):", "ModuleNotFoundError: No module named 'flask_cors'"], exitCode: 1 },
    { lines: ["Error: Cannot find module 'express'"] },
  ])("classifies a missing module as an import error", (input) => {
    const d = diagnoseCrashLoop(input);
    expect(d?.cause).toBe("import_error");
  });

  it.each([
    { lines: ["connect ECONNREFUSED 10.0.0.5:5432"], exitCode: 1 },
    { lines: ["could not connect to server: Connection refused"] },
  ])("classifies a refused database connection", (input) => {
    const d = diagnoseCrashLoop(input);
    expect(d?.cause).toBe("connection_refused");
  });

  it.each([
    { lines: ["worker started"], exitCode: 137 },
    { lines: [], reason: "oom-kill" },
  ])("classifies an out-of-memory exit", (input) => {
    const d = diagnoseCrashLoop(input);
    expect(d?.cause).toBe("out_of_memory");
  });

  it("classifies a service that never became ready from a log or health state", () => {
    const d = diagnoseCrashLoop({ lines: ["listening on 3000", "Health check failed after 30s"] });
    expect(d?.cause).toBe("never_ready");
    expect(diagnoseCrashLoop({ lines: ["listening"], healthFailing: true })?.cause).toBe("never_ready");
  });

  it("prefers the import error when several causes match", () => {
    const d = diagnoseCrashLoop({
      lines: ["ECONNREFUSED 127.0.0.1:6379", "ImportError: cannot import name 'x'"],
      exitCode: 137,
    });
    expect(d?.cause).toBe("import_error");
  });

  it("returns null when nothing matches", () => {
    expect(diagnoseCrashLoop({ lines: ["all good", "request served"], exitCode: 0 })).toBeNull();
    expect(diagnoseCrashLoop({ lines: [] })).toBeNull();
  });
});
