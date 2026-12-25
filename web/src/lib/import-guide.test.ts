import { describe, expect, it } from "vitest";
import {
  onlyRunningAppInTheWay,
  pushCommand,
  serviceNameProblem,
  suggestedBranch,
  switchOutcome,
} from "@/lib/import-guide";

describe("switchOutcome", () => {
  it("trusts the saved state over the request's error", () => {
    expect(switchOutcome({ state: "completed" }, false, "Failed to fetch")).toEqual({ kind: "done" });
    expect(switchOutcome({ state: "failed" }, true, "It did not start.")).toEqual({
      kind: "original-running",
      message: "It did not start.",
    });
  });

  it("never claims the original is running while the server still holds the guard", () => {
    expect(switchOutcome({ state: "executing" }, true, "x")).toEqual({ kind: "unknown" });
    expect(switchOutcome({ state: "executing" }, false, "x")).toEqual({ kind: "waiting" });
  });

  it("reads an unused plan as a refusal only when the server answered", () => {
    expect(switchOutcome({ state: "planned" }, true, "Busy.")).toEqual({ kind: "original-running", message: "Busy." });
    expect(switchOutcome({ state: "planned" }, false, "Busy.")).toEqual({ kind: "waiting" });
  });
});

describe("pushCommand", () => {
  it("pushes the running commit to its own branch, from the app's folder", () => {
    expect(pushCommand("apps/blog", "egg-import")).toBe("cd ~/apps/blog && git push origin HEAD:refs/heads/egg-import");
    expect(pushCommand(null, "egg-import")).toBe("git push origin HEAD:refs/heads/egg-import");
  });

  it("quotes anything a shell would read", () => {
    expect(pushCommand("my app; rm x", "egg-import")).toBe(
      "cd ~/'my app; rm x' && git push origin HEAD:refs/heads/egg-import"
    );
    expect(pushCommand("it's", "a$(b)")).toBe("cd ~/'it'\\''s' && git push origin 'HEAD:refs/heads/a$(b)'");
  });

  it("never suggests the production branch", () => {
    expect(suggestedBranch("main")).toBe("egg-import");
    expect(suggestedBranch("egg-import")).not.toBe("egg-import");
  });
});

describe("serviceNameProblem", () => {
  it("accepts what the server accepts and explains the rest", () => {
    expect(serviceNameProblem("my-app.service")).toBeNull();
    expect(serviceNameProblem("my-app")).toMatch(/\.service/);
    expect(serviceNameProblem("egg-blog.service")).toMatch(/belong to Egg/);
    expect(serviceNameProblem("a b.service")).not.toBeNull();
    expect(serviceNameProblem("")).not.toBeNull();
  });
});

describe("onlyRunningAppInTheWay", () => {
  it("allows saving a project for an import only when the running app is the whole problem", () => {
    expect(
      onlyRunningAppInTheWay([
        { kind: "port", name: "port 3000" },
        { kind: "unit", name: "blog.service" },
        { kind: "process", name: "node (pid 9)" },
      ])
    ).toBe(true);
    expect(onlyRunningAppInTheWay([])).toBe(false);
    expect(
      onlyRunningAppInTheWay([
        { kind: "port", name: "port 3000" },
        { kind: "folder", name: "~/.egg/blog" },
      ])
    ).toBe(false);
    expect(onlyRunningAppInTheWay([{ kind: "unit", name: "egg-blog-ab.service" }])).toBe(false);
  });
});
