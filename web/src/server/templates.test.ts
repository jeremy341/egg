import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { Principal, Scope } from "@/server/api-tokens";
import { endpointById } from "@/server/api-v1";
import { upsertUser } from "@/server/auth/session";
import { schema } from "@/server/db";
import { createProjectInput } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";
import * as connections from "@/server/providers/connections";
import { buildTemplateProjectInput } from "@/server/api-v1-templates";
import { APP_TEMPLATES, appTemplateCatalogSchema, appTemplateSchema } from "@/server/templates";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let userId: string;
let serverId: string;
let publicProviderClient: ReturnType<typeof vi.spyOn>;

const principal = (scopes: Scope[]): Principal => ({
  userId,
  tokenId: "template-test-token",
  scopes,
  projectIds: [],
});

beforeAll(async () => {
  ctx = await useFreshDb();
  userId = (await upsertUser({ id: "template-owner", name: "Template Owner", email: null, slackId: null })).id;
  serverId = (await createServer(userId, "template-test-server")).id;
  publicProviderClient = vi.spyOn(connections, "publicProviderClient").mockImplementation(() => {
    throw new Error("Unexpected public provider lookup in the template creation test.");
  });
});

afterAll(async () => {
  vi.restoreAllMocks();
  await ctx.cleanup();
});

describe("project template catalog", () => {
  it("validates its entries, unique slugs, public GitHub URLs, and project creation inputs", () => {
    expect(appTemplateCatalogSchema.parse(APP_TEMPLATES)).toEqual(APP_TEMPLATES);
    expect(APP_TEMPLATES).toHaveLength(6);
    expect(new Set(APP_TEMPLATES.map((template) => template.slug)).size).toBe(APP_TEMPLATES.length);

    for (const template of APP_TEMPLATES) {
      expect(appTemplateSchema.safeParse(template).success).toBe(true);
      expect(template.repoUrl).toMatch(/^https:\/\/github\.com\//);
      expect(template.branch).toBe("main");
      expect(createProjectInput.safeParse(buildTemplateProjectInput({ template: template.slug, serverId: "server-1" })).success).toBe(true);

      if (template.runtime !== "static") expect(template.startCommand.trim()).not.toBe("");
      if (["node", "python", "go"].includes(template.runtime)) expect(template.installCommand.trim()).not.toBe("");
      if (["static", "go"].includes(template.runtime)) expect(template.buildCommand.trim()).not.toBe("");
      expect(template.env.every((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name))).toBe(true);
    }
  });

  it("maps a template and overrides to the exact native createProject input", () => {
    expect(buildTemplateProjectInput({
      template: "vite-react",
      serverId: "server-123",
      slug: "dashboard",
      name: "Team Dashboard",
      port: 4_174,
    })).toEqual({
      serverId: "server-123",
      name: "Team Dashboard",
      slug: "dashboard",
      repoUrl: "https://github.com/vitejs/vite.git",
      productionBranch: "main",
      rootDir: "packages/create-vite/template-react",
      runtime: "node",
      workloadKind: "web",
      deploymentMode: "native",
      autoDeploy: false,
      installCommand: "npm install",
      buildCommand: "npm run build",
      startCommand: "npm run preview -- --host 0.0.0.0 --port $PORT",
      port: 4_174,
      healthPath: "/",
    });
  });
});

describe("project template API endpoints", () => {
  it("registers read-only listing and creates through the shared project service with unique slugs", async () => {
    const listEndpoint = endpointById("list_project_templates");
    const createEndpoint = endpointById("create_project_from_template");

    expect(listEndpoint).toMatchObject({ method: "GET", path: "/templates", scope: "projects:read", readOnly: true });
    expect(createEndpoint).toMatchObject({ method: "POST", path: "/projects/from-template", scope: "projects:write", status: 201 });
    expect(await listEndpoint!.run(principal(["projects:read"]), {} as never)).toEqual({ templates: APP_TEMPLATES });
    await expect(listEndpoint!.run(principal(["projects:write"]), {} as never)).rejects.toMatchObject({ status: 403 });
    await expect(createEndpoint!.run(principal(["projects:read"]), { template: "express", serverId } as never)).rejects.toMatchObject({ status: 403 });

    const firstInput = createEndpoint!.input.parse({ template: "express", serverId });
    const first = createEndpoint!.response.parse(await createEndpoint!.run(principal(["projects:write"]), firstInput as never)) as {
      project: { id: string; slug: string; name: string };
    };
    expect(first.project).toMatchObject({ slug: "express-hello-world", name: "Express Hello World" });

    const secondInput = createEndpoint!.input.parse({ template: "express", serverId, port: 3_002 });
    const second = createEndpoint!.response.parse(await createEndpoint!.run(principal(["projects:write"]), secondInput as never)) as {
      project: { id: string; slug: string; name: string };
    };
    expect(second.project.slug).toMatch(/^express-hello-world-[a-f0-9]{6}$/);

    const saved = await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, second.project.id)).get();
    expect(saved).toMatchObject({
      serverId,
      slug: second.project.slug,
      repoUrl: "https://github.com/render-examples/express-hello-world.git",
      productionBranch: "main",
      runtime: "node",
      port: 3_002,
      startCommand: "npm start",
    });
    expect(publicProviderClient).not.toHaveBeenCalled();
  });
});
