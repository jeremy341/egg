import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {}, push: () => {} }) }));
vi.mock("next/link", () => ({ default: ({ children, ...rest }: { children: unknown; href: string }) => createElement("a", rest, children as never) }));
import { DetectedSummary } from "@/components/env-import";
import { Configure, resolvePort, resolveSettings } from "@/components/new-project-flow";
import { detectRepo } from "@/server/repo-detect";

const node = detectRepo({
  "package.json": JSON.stringify({ scripts: { build: "tsc", start: "node ." } }),
  "package-lock.json": "",
});
const python = detectRepo({ "requirements.txt": "flask" });
const bot = detectRepo({ "package.json": JSON.stringify({ scripts: { start: "node bot.js" }, dependencies: { "discord.js": "14" } }) });
const site = detectRepo({ "package.json": JSON.stringify({ scripts: { build: "vite build" }, devDependencies: { vite: "7" } }) });

describe("settings found in the repository", () => {
  it("are applied without a button press", () => {
    expect(resolveSettings(node, {})).toMatchObject({
      runtime: "node", workloadKind: "web", installCommand: "npm ci", buildCommand: "npm run build", startCommand: "npm start", matchesDetection: true,
    });
    expect(resolveSettings(bot, {}).workloadKind).toBe("worker");
    expect(resolveSettings(site, {})).toMatchObject({ runtime: "static", outputDir: "dist", workloadKind: "web" });
  });

  it("never overwrite a field the person edited, even when another folder or branch is read", () => {
    for (const detection of [node, python, null]) {
      expect(resolveSettings(detection, { startCommand: "node server.js" }).startCommand).toBe("node server.js");
    }
    expect(resolveSettings(node, { installCommand: "" })).toMatchObject({ installCommand: "", matchesDetection: false });
    expect(resolveSettings(bot, { workloadKind: "web" }).workloadKind).toBe("web");
  });

  it("leave nothing behind when the next read finds something else or nothing", () => {
    expect(resolveSettings(python, {})).toMatchObject({ runtime: "python", installCommand: "", buildCommand: "", startCommand: "" });
    expect(resolveSettings(null, {})).toMatchObject({ runtime: "node", installCommand: "", startCommand: "" });
  });

  it("drop detected commands when the person picks a different preset, and bring them back with it", () => {
    expect(resolveSettings(node, { runtime: "python" })).toMatchObject({ installCommand: "", buildCommand: "", startCommand: "" });
    expect(resolveSettings(node, { runtime: "node" }).installCommand).toBe("npm ci");
  });

  it("keep following a bot suggestion after only the preset was changed", () => {
    expect(resolveSettings(bot, { runtime: "bun" }).workloadKind).toBe("worker");
  });

  it("give a web app a port and a bot none until the person types one", () => {
    expect(resolvePort(null, "web")).toBe("3000");
    expect(resolvePort(null, "worker")).toBe("");
    expect(resolvePort("8080", "worker")).toBe("8080");
    expect(resolvePort("", "web")).toBe("");
  });

  it("never pair a worker with a static site", () => {
    expect(resolveSettings(site, { workloadKind: "worker" })).toMatchObject({ runtime: "node", workloadKind: "worker" });
  });
});

describe("We found", () => {
  const summary = (applied: boolean) =>
    renderToStaticMarkup(createElement(DetectedSummary, { detection: node, applied, onUse() {}, onPickRoot() {} }));

  it("offers to put the found settings back only after they were changed", () => {
    expect(summary(true)).not.toContain("Use these settings");
    expect(summary(true)).toContain("Egg filled in the settings for you.");
    expect(summary(false)).toContain("Use these settings");
  });
});

describe("the configure step", () => {
  const render = (branch: string, github = false) =>
    renderToStaticMarkup(
      createElement(Configure, {
        source: { repoUrl: "https://github.com/sam/recipe-api", repoFullName: github ? "sam/recipe-api" : null, installationId: github ? 42 : null, branch, sourceProvider: github ? "github" : "generic", providerConnectionId: null },
        servers: [{ id: "s1", host: "hackclub.app", nestUsername: "sam", status: "connected" }],
        onBack: () => {},
      })
    );
  const deploy = (out: string) => /<button[^>]*data-tour="deploy"[^>]*>/.exec(out)![0];

  it("keeps the technical fields inside a closed Advanced section and leaves Deploy on", () => {
    const out = render("main");
    const advanced = out.slice(out.indexOf("<details"), out.indexOf("</details>"));
    for (const id of ["np-workload", "np-mode", "np-runtime", "np-branch", "np-root", "np-port", "np-install", "np-start", "np-build", "np-adopt"]) {
      expect(advanced).toContain(`id="${id}"`);
    }
    expect(advanced).not.toContain('id="np-name"');
    expect(advanced).not.toContain('id="np-server"');
    expect(out).not.toMatch(/<details[^>]*open=""/);
    expect(deploy(out)).not.toContain('disabled=""');
  });

  it("opens Advanced by itself when a value inside needs attention", () => {
    expect(render("")).toMatch(/<details[^>]*open=""/);
  });

  it("says why Deploy waits while the repository is being read", () => {
    const out = render("main", true);
    expect(deploy(out)).toContain('disabled=""');
    expect(deploy(out)).toContain('aria-describedby="np-why np-next-step"');
    expect(out).toContain("Wait a moment while Egg reads your code.");
  });
});
