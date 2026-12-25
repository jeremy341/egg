import { readdirSync } from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";

/*
 * A fetch that answers /api/v1 with the app's real route files, chosen as Next chooses them.
 * A fake fetch accepts any request; this one finds a missing route or a field the API refuses.
 */

const ROOT = path.resolve(__dirname, "../../app/api/v1");

/** Static segments beat [param], which beats [...rest]. */
const rank = (segments: string[]) => segments.map((s) => (s.startsWith("[...") ? 2 : s.startsWith("[") ? 1 : 0)).join("");

function matchRoute(segments: string[]) {
  return readdirSync(ROOT, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.name === "route.ts")
    .map((entry) => path.relative(ROOT, entry.parentPath).split(path.sep))
    .filter((dir) =>
      dir.at(-1)!.startsWith("[...") ? segments.length >= dir.length : segments.length === dir.length
    )
    .filter((dir) => dir.every((s, i) => s.startsWith("[") || s === segments[i]))
    .sort((a, b) => rank(a).localeCompare(rank(b)))[0];
}

export async function v1Fetch(input: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  const url = new URL(input);
  const segments = url.pathname.replace(/^\/api\/v1\//, "").split("/").map(decodeURIComponent);
  const dir = matchRoute(segments);
  if (!dir) return new Response("Not Found", { status: 404 });
  const params: Record<string, string | string[]> = {};
  dir.forEach((s, i) => {
    if (s.startsWith("[...")) params[s.slice(4, -1)] = segments.slice(i);
    else if (s.startsWith("[")) params[s.slice(1, -1)] = segments[i];
  });
  // Ignored by Vite's analysis: the path is nested, so it is resolved when the test runs.
  const handlers = await import(/* @vite-ignore */ `@/app/api/v1/${dir.join("/")}/route`);
  const handler = handlers[init.method ?? "GET"];
  if (!handler) return new Response("Method Not Allowed", { status: 405 });
  return handler(new NextRequest(url, init), { params: Promise.resolve(params) }) as Promise<Response>;
}
