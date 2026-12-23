import { describe, expect, it } from "vitest";
import { filterTemplates, isValidPort, isValidProjectName, suggestName, suggestPort } from "@/components/template-choices";
import { buildTemplateProjectInput } from "@/server/api-v1-templates";
import { isValidSlug } from "@/server/deploy/layout";
import { createProjectInput } from "@/server/projects";
import { APP_TEMPLATES } from "@/server/templates";

const templates = [
  { slug: "flask", name: "Flask Hello World", description: "A minimal Flask app.", runtimeName: "Python" },
  { slug: "vite-react", name: "React + Vite", description: "Build a React app.", runtimeName: "Node.js" },
];

describe("template search", () => {
  it("matches every word against the name, description and runtime", () => {
    expect(filterTemplates(templates, "  ")).toEqual(templates);
    expect(filterTemplates(templates, "PYTHON").map((t) => t.slug)).toEqual(["flask"]);
    expect(filterTemplates(templates, "react node").map((t) => t.slug)).toEqual(["vite-react"]);
    expect(filterTemplates(templates, "react python")).toEqual([]);
  });
});

describe("template project suggestions", () => {
  it("takes the first free name and keeps it within 40 characters", () => {
    expect(suggestName("flask", new Set())).toBe("flask");
    expect(suggestName("flask", new Set(["flask", "flask-2"]))).toBe("flask-3");
    const long = "a".repeat(40);
    expect(suggestName(long, new Set([long]))).toBe(`${"a".repeat(38)}-2`);
  });

  it("takes the first free port outside the preview range", () => {
    expect(suggestPort(3000, new Set())).toBe(3000);
    expect(suggestPort(3000, new Set([3000, 3001]))).toBe(3002);
    expect(suggestPort(19999, new Set([19999]))).toBe(30000);
  });

  it("suggests names and ports the server accepts for every catalog entry", () => {
    for (const template of APP_TEMPLATES) {
      const slug = suggestName(template.slug, new Set([template.slug]));
      const port = suggestPort(template.port, new Set([template.port]));
      expect(isValidProjectName(slug)).toBe(true);
      const body = { ...buildTemplateProjectInput({ template: template.slug, serverId: "server-1" }), name: slug, slug, port };
      expect(createProjectInput.safeParse(body).success).toBe(true);
    }
  });
});

describe("template form rules", () => {
  it("agrees with the server on project names", () => {
    for (const name of ["a", "my-app", "app2", "", "-app", "app-", "My-App", "a b", "a".repeat(40), "a".repeat(41)]) {
      expect(isValidProjectName(name)).toBe(isValidSlug(name));
    }
    expect(isValidProjectName("app-pv-1a2b3c4d")).toBe(false);
  });

  it("agrees with the server on ports", () => {
    const base = buildTemplateProjectInput({ template: "express", serverId: "server-1" });
    for (const port of [1024, 3000, 19999, 20000, 29999, 30000, 65535, 65536, 3000.5]) {
      expect(isValidPort(port)).toBe(createProjectInput.safeParse({ ...base, port }).success);
    }
  });

  it("refuses ports below 1024, which createProject keeps for container images", () => {
    // The input schema allows these; createProject rejects them for source apps afterwards.
    expect([1, 80, 1023].filter(isValidPort)).toEqual([]);
  });
});
