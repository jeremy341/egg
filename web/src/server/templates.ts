import { z } from "zod";
import { RUNTIMES, WORKLOAD_KINDS } from "@/server/db/schema";

const command = z
  .string()
  .trim()
  .max(500)
  .refine((value) => !/[\r\n]/.test(value), "Commands must be a single line");

const repoPath = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((value) => !value.startsWith("/") && !value.split(/[\\/]/).includes(".."), "Path must stay inside the repository");

export const appTemplateSchema = z
  .object({
    slug: z.string().trim().min(1).max(40).regex(/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/),
    name: z.string().trim().min(1).max(60),
    description: z
      .string()
      .trim()
      .min(1)
      .max(240)
      .refine((value) => /[.!?]$/.test(value), "Use one sentence."),
    repoUrl: z
      .string()
      .url()
      .max(300)
      .refine((value) => {
        const url = new URL(value);
        return url.protocol === "https:" && url.hostname === "github.com" && !url.username && !url.password;
      }, "Templates must use a public HTTPS GitHub repository."),
    branch: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9._/-]+$/)
      .refine((value) => !value.startsWith("-") && !value.includes(".."), "Invalid branch name"),
    rootDir: repoPath,
    runtime: z.enum(RUNTIMES),
    workloadKind: z.enum(WORKLOAD_KINDS),
    installCommand: command,
    buildCommand: command,
    startCommand: command,
    outputDir: repoPath.optional(),
    port: z
      .number()
      .int()
      .min(1_024)
      .max(65_535)
      .refine((value) => value < 20_000 || value > 29_999, "Ports 20000 to 29999 are reserved for previews"),
    healthPath: z.string().trim().max(200).regex(/^\//, "Must start with /"),
    env: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)),
  })
  .superRefine((template, ctx) => {
    if (template.runtime === "static" && !template.buildCommand) {
      ctx.addIssue({ code: "custom", path: ["buildCommand"], message: "Static templates need a build command." });
    }
    if (template.runtime !== "static" && !template.startCommand) {
      ctx.addIssue({ code: "custom", path: ["startCommand"], message: "Service templates need a start command." });
    }
    if (["node", "python", "go"].includes(template.runtime) && !template.installCommand) {
      ctx.addIssue({ code: "custom", path: ["installCommand"], message: "This runtime needs an install command." });
    }
    if (template.runtime === "go" && !template.buildCommand) {
      ctx.addIssue({ code: "custom", path: ["buildCommand"], message: "Go templates need a build command." });
    }
  });

export const appTemplateCatalogSchema = z
  .array(appTemplateSchema)
  .min(6)
  .max(8)
  .superRefine((templates, ctx) => {
    const seen = new Set<string>();
    templates.forEach((template, index) => {
      if (seen.has(template.slug)) {
        ctx.addIssue({ code: "custom", path: [index, "slug"], message: `Duplicate template slug: ${template.slug}` });
      }
      seen.add(template.slug);
    });
  });

export type AppTemplate = z.infer<typeof appTemplateSchema>;

/** Curated project starters; env contains names only, never preset values. */
export const APP_TEMPLATES: AppTemplate[] = appTemplateCatalogSchema.parse([
  {
    slug: "static-vite",
    name: "Static site",
    description: "Build and serve a plain Vite site from the official vanilla starter.",
    repoUrl: "https://github.com/vitejs/vite.git",
    branch: "main",
    rootDir: "packages/create-vite/template-vanilla",
    runtime: "static",
    workloadKind: "web",
    installCommand: "npm install",
    buildCommand: "npm run build",
    startCommand: "",
    outputDir: "dist",
    port: 3000,
    healthPath: "/",
    env: [],
  },
  {
    slug: "vite-react",
    name: "React + Vite",
    description: "Build a React app from Vite's official React starter.",
    repoUrl: "https://github.com/vitejs/vite.git",
    branch: "main",
    rootDir: "packages/create-vite/template-react",
    runtime: "node",
    workloadKind: "web",
    installCommand: "npm install",
    buildCommand: "npm run build",
    startCommand: "npm run preview -- --host 0.0.0.0 --port $PORT",
    port: 4173,
    healthPath: "/",
    env: [],
  },
  {
    slug: "express",
    name: "Express Hello World",
    description: "Start a small Express service from Render's maintained example.",
    repoUrl: "https://github.com/render-examples/express-hello-world.git",
    branch: "main",
    rootDir: ".",
    runtime: "node",
    workloadKind: "web",
    installCommand: "npm install",
    buildCommand: "",
    startCommand: "npm start",
    port: 3001,
    healthPath: "/",
    env: [],
  },
  {
    slug: "flask",
    name: "Flask Hello World",
    description: "Start a minimal Flask app from Render's maintained example.",
    repoUrl: "https://github.com/render-examples/flask-hello-world.git",
    branch: "main",
    rootDir: ".",
    runtime: "python",
    workloadKind: "web",
    installCommand: "pip install -r requirements.txt",
    buildCommand: "",
    startCommand: "gunicorn app:app --bind 0.0.0.0:$PORT",
    port: 8000,
    healthPath: "/",
    env: [],
  },
  {
    slug: "fastapi",
    name: "FastAPI Hello World",
    description: "Start a FastAPI service from Render's maintained example.",
    repoUrl: "https://github.com/render-examples/fastapi.git",
    branch: "main",
    rootDir: ".",
    runtime: "python",
    workloadKind: "web",
    installCommand: "pip install -r requirements.txt",
    buildCommand: "",
    startCommand: "uvicorn main:app --host 0.0.0.0 --port $PORT",
    port: 8001,
    healthPath: "/",
    env: [],
  },
  {
    slug: "go-hello-world",
    name: "Go web service",
    description: "Start a Go web service from Render's maintained Gin example.",
    repoUrl: "https://github.com/render-examples/go-gin-web-server.git",
    branch: "main",
    rootDir: ".",
    runtime: "go",
    workloadKind: "web",
    installCommand: "go mod download",
    buildCommand: "go build -o .egg-app .",
    startCommand: "./.egg-app",
    port: 8080,
    healthPath: "/",
    env: [],
  },
]);

const templateSlugs = APP_TEMPLATES.map((template) => template.slug) as [string, ...string[]];
export const appTemplateSlugSchema = z.enum(templateSlugs);

export function getAppTemplate(slug: string): AppTemplate | undefined {
  return APP_TEMPLATES.find((template) => template.slug === slug);
}
