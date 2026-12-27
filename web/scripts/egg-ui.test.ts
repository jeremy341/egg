import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { runUi } from "../egg-ui.mjs";

const project = (id: string) => ({ id, slug: id, name: id, monitor: "up", latestDeployment: null });

/** The terminal UI on a fake terminal and a fake API. */
function start(respond: (path: string, method: string) => unknown) {
  const calls: string[] = [];
  let screen = "";
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode() {}, setEncoding() {}, resume() {}, pause() {} });
  const stdout = { isTTY: true, columns: 100, rows: 30, write: (text: string) => ((screen = text), true) };
  const fetch = async (url: string, init: { method: string }) => {
    const path = url.replace("https://egg.test/api/v1", "");
    calls.push(`${init.method} ${path}`);
    const body = await respond(path, init.method);
    return { ok: true, status: 200, json: async () => body };
  };
  const done = runUi({ env: { EGG_TOKEN: "t", EGG_URL: "https://egg.test" }, stdin, stdout, fetch } as never);
  return { calls, press: (keys: string) => stdin.emit("data", keys), screen: () => screen, done };
}

describe("egg ui", () => {
  it("deploys the project it named, after the list has moved under the cursor", async () => {
    vi.useFakeTimers();
    try {
      let projects = [project("alpha"), project("beta")];
      const ui = start((path) => (path === "/projects" ? { projects } : {}));
      await vi.advanceTimersByTimeAsync(0);
      ui.press("d");
      expect(ui.screen()).toContain("deployment of alpha?");
      projects = [project("newest"), ...projects];
      await vi.advanceTimersByTimeAsync(5000);
      expect(ui.screen()).toContain("> alpha");
      ui.press("y");
      await vi.advanceTimersByTimeAsync(0);
      expect(ui.calls.filter((call) => call.startsWith("POST"))).toEqual(["POST /projects/alpha/deployments"]);
      ui.press("q");
      await ui.done;
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a slow answer for a project that was closed before another was opened", async () => {
    let release = () => {};
    const slow = new Promise<void>((resolve) => (release = resolve));
    const ui = start(async (path) => {
      if (path === "/projects") return { projects: [project("alpha"), project("beta")] };
      const id = path.split("/")[2];
      if (id === "alpha") await slow;
      return { project: project(id ?? ""), deployments: [], lines: [`log of ${id}`] };
    });
    await vi.waitFor(() => expect(ui.screen()).toContain("> alpha"));
    ui.press("\r");
    ui.press("\u001b");
    await vi.waitFor(() => expect(ui.screen()).toContain("Projects (2)"));
    ui.press("j");
    ui.press("\r");
    release();
    await vi.waitFor(() => expect(ui.screen()).toContain("log of beta"));
    expect(ui.screen()).not.toContain("log of alpha");
    ui.press("q");
    await ui.done;
  });

  it("keeps a new deployment out of another project opened meanwhile, and loads that project", async () => {
    let release = () => {};
    const slow = new Promise<void>((resolve) => (release = resolve));
    const ui = start(async (path, method) => {
      if (method === "POST") return slow.then(() => ({ deployment: { id: "dep_alpha", state: "queued" } }));
      if (path === "/projects") return { projects: [project("alpha"), project("beta")] };
      return { project: project(path.split("/")[2] ?? ""), deployments: [], lines: ["log of beta"] };
    });
    await vi.waitFor(() => expect(ui.screen()).toContain("> alpha"));
    ui.press("d");
    ui.press("y");
    ui.press("j");
    ui.press("\r");
    release();
    await vi.waitFor(() => expect(ui.screen()).toContain("log of beta"));
    ui.press("q");
    await ui.done;
  });
});
