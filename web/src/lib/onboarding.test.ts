import { describe, expect, it } from "vitest";
import type { Marks, OnboardingFacts } from "@/lib/onboarding-marks";
import {
  SEGMENTS,
  deploymentSlug,
  normalisePath,
  resolveSteps,
  selectSegment,
  stageOf,
  type Context,
  type Segment,
  type Variant,
} from "@/lib/onboarding";

/* ---------- fixtures ---------- */

const NO_SERVER: OnboardingFacts = {
  servers: [],
  projectCount: 0,
  firstProject: null,
  firstDeployment: null,
  hasActiveDomain: false,
};
const PENDING: OnboardingFacts = { ...NO_SERVER, servers: [{ status: "pending" }] };
const CONNECTED: OnboardingFacts = { ...NO_SERVER, servers: [{ status: "connected" }] };
const BUILDING: OnboardingFacts = {
  ...CONNECTED,
  projectCount: 1,
  firstProject: { slug: "blog" },
  firstDeployment: { state: "building" },
};
const FAILED: OnboardingFacts = { ...BUILDING, firstDeployment: { state: "error" } };
const READY: OnboardingFacts = { ...BUILDING, firstDeployment: { state: "ready" } };
const LIVE: OnboardingFacts = { ...READY, hasActiveDomain: true };

const VARIANT: Variant = {
  github: "installed",
  hostKeyPending: false,
  conflicts: false,
  deploymentFailed: false,
  localMode: false,
};

const DEPLOYMENT_PAGE = "/projects/blog/deployments/d1";

function ctx(path: string, facts: OnboardingFacts, marks: Marks = {}, extra: Partial<Context> = {}): Context {
  return { path, facts, marks, variant: VARIANT, ...extra };
}

const idOf = (context: Context) => selectSegment(context)?.id ?? null;

/* ---------- selectSegment ---------- */

describe("selectSegment", () => {
  type Row = [string, Context, string | null];

  const rows: Row[] = [
    // chapter 1
    ["new user on /projects starts the welcome", ctx("/projects", NO_SERVER), "connect-projects"],
    ["new user on /connect starts the setup", ctx("/connect", NO_SERVER), "connect-setup"],
    ["pending server on /connect resumes (back from the Nest dashboard)", ctx("/connect", PENDING), "connect-setup"],
    ["pending server on /projects gets no welcome", ctx("/projects", PENDING), null],
    ["new user on /new gets nothing", ctx("/new", NO_SERVER), null],
    ["connected server on /connect gets nothing (it already has one)", ctx("/connect", CONNECTED), null],
    ["chapter 1 skipped: not on /projects", ctx("/projects", NO_SERVER, { connect: "skipped" }), null],
    ["chapter 1 done, server gone again: not started again", ctx("/projects", NO_SERVER, { connect: "done" }), null],
    ["other marks and no server: chapter 1 is not started", ctx("/projects", NO_SERVER, { import: "done" }), null],

    // chapter 2
    ["skipped chapter 1 then /new with a connected server", ctx("/new", CONNECTED, { connect: "skipped" }), null],
    ["connected server, no project, no marks, on /new", ctx("/new", CONNECTED), "import-new"],
    ["chapter 1 done, on /new", ctx("/new", CONNECTED, { connect: "done" }), "import-new"],
    ["pending server on /new gets nothing", ctx("/new", PENDING, { connect: "done" }), null],
    ["chapter 2 skipped", ctx("/new", CONNECTED, { connect: "done", import: "skipped" }), null],
    ["chapter 2 done but no project (deleted): not started again", ctx("/new", CONNECTED, { import: "done" }), null],
    ["a project exists: chapter 2 is not needed", ctx("/new", BUILDING, { connect: "done" }), null],

    // existing users
    ["existing user on /projects", ctx("/projects", BUILDING), null],
    ["existing user on a deployment page, ready", ctx(DEPLOYMENT_PAGE, READY), null],
    ["existing user on /domains, ready and no domain", ctx("/domains", READY), null],
    ["existing user on /domains, live", ctx("/domains", LIVE), null],

    // chapter 3
    ["chapter 2 done, building", ctx(DEPLOYMENT_PAGE, BUILDING, { connect: "done", import: "done" }), "deploy-deployment"],
    ["chapter 2 done, failed", ctx(DEPLOYMENT_PAGE, FAILED, { import: "done" }), "deploy-deployment"],
    ["chapter 2 done, deployment of another project", ctx("/projects/other/deployments/d1", BUILDING, { import: "done" }), null],
    ["chapter 2 skipped, building", ctx(DEPLOYMENT_PAGE, BUILDING, { connect: "done", import: "skipped" }), null],
    ["marks from another chapter, first deployment under way", ctx(DEPLOYMENT_PAGE, BUILDING, { connect: "done" }), "deploy-deployment"],
    ["marks from another chapter, already ready: left alone", ctx(DEPLOYMENT_PAGE, READY, { connect: "done" }), null],
    ["paused chapter 3 and only that mark", ctx(DEPLOYMENT_PAGE, READY, { deploy: "paused" }), "deploy-deployment"],
    ["paused chapter 3, failed again", ctx(DEPLOYMENT_PAGE, FAILED, { import: "done", deploy: "paused" }), "deploy-deployment"],
    ["chapter 3 done and ready", ctx(DEPLOYMENT_PAGE, READY, { import: "done", deploy: "done" }), null],
    ["a deployment path without a slug on /projects/blog", ctx("/projects/blog", BUILDING, { import: "done" }), null],

    // chapter 4
    ["chapter 3 done, ready, no domain", ctx("/domains", READY, { deploy: "done" }), "address-domains"],
    ["chapter 3 done, redeploying", ctx("/domains", BUILDING, { deploy: "done" }), "address-domains"],
    ["chapter 3 paused and now ready", ctx("/domains", READY, { deploy: "paused" }), "address-domains"],
    ["chapter 3 paused and still building", ctx("/domains", BUILDING, { deploy: "paused" }), null],
    ["chapter 3 skipped", ctx("/domains", READY, { deploy: "skipped" }), null],
    ["chapter 4 skipped", ctx("/domains", READY, { deploy: "done", address: "skipped" }), null],
    ["chapter 4 done", ctx("/domains", READY, { deploy: "done", address: "done" }), null],
    ["an active domain exists", ctx("/domains", LIVE, { deploy: "done" }), null],
    ["no project", ctx("/domains", CONNECTED, { deploy: "done" }), null],

    // paths
    ["a path that matches nothing", ctx("/settings", NO_SERVER), null],
    ["/projects/blog is not a deployment page", ctx("/projects/blog", NO_SERVER), null],
    ["/projects/blog/deployments (no id)", ctx("/projects/blog/deployments", BUILDING, { import: "done" }), null],
    ["a trailing slash and a query are ignored", ctx("/connect/?from=nav", NO_SERVER), "connect-setup"],
    ["a hash is ignored", ctx("/projects#top", NO_SERVER), "connect-projects"],
    ["a path that only starts like a segment", ctx("/connections", NO_SERVER), null],
  ];

  it.each(rows)("%s", (_name, context, expected) => {
    expect(idOf(context)).toBe(expected);
  });

  describe("replay", () => {
    const replayRows: Row[] = [
      ["a done chapter 1", ctx("/projects", CONNECTED, { connect: "done" }, { replay: "connect" }), "connect-projects"],
      ["chapter 1 on /connect with a connected server", ctx("/connect", CONNECTED, { connect: "done" }, { replay: "connect" }), "connect-setup"],
      ["chapter 1 on a page it does not run on", ctx("/new", CONNECTED, {}, { replay: "connect" }), null],
      ["an existing user (no marks) replays chapter 2", ctx("/new", READY, {}, { replay: "import" }), "import-new"],
      ["chapter 3 on any project's deployment", ctx("/projects/other/deployments/d9", READY, { deploy: "done" }, { replay: "deploy" }), "deploy-deployment"],
      ["chapter 4 with an active domain", ctx("/domains", LIVE, { address: "done" }, { replay: "address" }), "address-domains"],
      ["only the replayed chapter is considered", ctx("/domains", READY, { deploy: "done" }, { replay: "import" }), null],
    ];
    it.each(replayRows)("%s", (_name, context, expected) => {
      expect(idOf(context)).toBe(expected);
    });

    it("does not change the marks or the facts it was given", () => {
      const marks: Marks = { connect: "done" };
      const context = ctx("/projects", CONNECTED, marks, { replay: "connect" });
      selectSegment(context);
      expect(marks).toEqual({ connect: "done" });
    });
  });
});

/* ---------- stageOf ---------- */

describe("stageOf", () => {
  it.each([
    [NO_SERVER, "no-server"],
    [PENDING, "server-pending"],
    [CONNECTED, "connected-no-project"],
    [BUILDING, "project-not-ready"],
    [FAILED, "project-not-ready"],
    [{ ...BUILDING, firstDeployment: null }, "project-not-ready"],
    [READY, "ready-no-domain"],
    [LIVE, "complete"],
  ] as [OnboardingFacts, string][])("reads %#", (facts, stage) => {
    expect(stageOf(facts)).toBe(stage);
  });
});

/* ---------- paths ---------- */

describe("paths", () => {
  it("normalises", () => {
    expect(normalisePath("/connect/")).toBe("/connect");
    expect(normalisePath("/new?x=1#y")).toBe("/new");
    expect(normalisePath("/")).toBe("/");
    expect(normalisePath("")).toBe("/");
  });

  it("reads the slug of a deployment page", () => {
    expect(deploymentSlug("/projects/blog/deployments/abc")).toBe("blog");
    expect(deploymentSlug("/projects/my%20app/deployments/abc/")).toBe("my app");
    expect(deploymentSlug("/projects/blog")).toBeNull();
    expect(deploymentSlug("/projects/blog/deployments")).toBeNull();
  });

  it("gives every segment a path that matches its own route", () => {
    const samples: Record<string, string> = {
      "/projects/<slug>/deployments/<id>": "/projects/blog/deployments/d1",
    };
    for (const segment of SEGMENTS) {
      expect(segment.path.test(samples[segment.route] ?? segment.route), segment.id).toBe(true);
    }
  });
});

/* ---------- conditional steps ---------- */

function segment(id: string): Segment {
  const found = SEGMENTS.find((s) => s.id === id);
  if (!found) throw new Error(`no segment ${id}`);
  return found;
}

describe("conditional steps", () => {
  it("links the failure step to the troubleshooting page", () => {
    const step = segment("deploy-deployment").steps.find((s) => s.anchor === "error-summary")!;
    expect(step.link?.href).toMatch(/^\/docs\/troubleshooting/);
  });

  it("sends the running step to the domains page", () => {
    const step = segment("deploy-deployment").steps.find((s) => s.next === "/domains")!;
    expect(step.next).toBe("/domains");
  });

  it("keeps the order of the three chapter 4 steps", () => {
    expect(segment("address-domains").steps.map((s) => s.anchor)).toEqual(["domain-form", "domain-steps", "domain-check"]);
  });
});

/* ---------- structure ---------- */

describe("structure", () => {
  it("never uses an anchor twice within the steps a person actually sees", () => {
    const github: Variant["github"][] = ["installed", "not-installed", "not-configured"];
    const flags = [false, true];
    const factsList = [NO_SERVER, PENDING, CONNECTED, BUILDING, FAILED, READY, LIVE];
    for (const seg of SEGMENTS) {
      for (const g of github) {
        for (const hostKeyPending of flags) {
          for (const conflicts of flags) {
            for (const deploymentFailed of flags) {
              for (const facts of factsList) {
                const context: Context = {
                  ...ctx("/", facts),
                  variant: { github: g, hostKeyPending, conflicts, deploymentFailed, localMode: false },
                };
                const anchors = resolveSteps(seg, context)
                  .map((s) => s.anchor)
                  .filter(Boolean);
                expect(new Set(anchors).size, `${seg.id} ${JSON.stringify(context.variant)}`).toBe(anchors.length);
              }
            }
          }
        }
      }
    }
  });

  it("gives every step that asks the person to act an anchor and no primary button", () => {
    for (const seg of SEGMENTS) {
      for (const step of seg.steps) {
        if (step.kind === "do") {
          expect(step.anchor, seg.id).toBeTruthy();
          expect(step.button, seg.id).toBeUndefined();
        }
      }
    }
  });

  it("sets a side on every anchored step, and none on a centred one", () => {
    for (const seg of SEGMENTS) {
      for (const step of seg.steps) {
        if (step.anchor) expect(["top", "right", "bottom", "left"], seg.id).toContain(step.side);
        else expect(step.side, seg.id).toBeUndefined();
      }
    }
  });
});
