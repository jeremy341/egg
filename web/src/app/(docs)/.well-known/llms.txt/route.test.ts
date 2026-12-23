import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { discoverRoutes } from "next/dist/build/route-discovery";
import { GET } from "./route";

const appDir = fileURLToPath(new URL("../../", import.meta.url));

describe("GET /.well-known/llms.txt", () => {
  it("uses the request origin for every Markdown link", async () => {
    const origin = "https://nest.example";
    const res = GET(new Request(`${origin}/.well-known/llms.txt`));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const body = await res.text();
    const links = [...body.matchAll(/^- \[[^\]]+\]\((https?:\/\/[^)]+)\)/gm)].map((match) => match[1]);
    expect(links.length).toBeGreaterThan(0);
    expect(links.every((url) => url.startsWith(`${origin}/`))).toBe(true);
  });

  it("is discovered by Next.js as a route at the literal /.well-known/llms.txt path", async () => {
    const { appRouteHandlers } = await discoverRoutes({
      appDir,
      pagesDir: undefined,
      pageExtensions: ["ts", "tsx", "js", "jsx"],
      isDev: false,
      baseDir: path.resolve(appDir, "..", ".."),
      isSrcDir: true,
      appDirOnly: true,
    });
    const routes = appRouteHandlers.map((h) => h.route);
    expect(routes).toContain("/.well-known/llms.txt");
    expect(routes).toContain("/llms.txt");
  });
});
