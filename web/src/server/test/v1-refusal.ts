import { ENDPOINTS } from "@/server/api-v1";

/**
 * Why the real API would refuse, or ignore part of, a request that a fake fetch accepted; null if it
 * would not. CLI tests answer with fakes, so without this a wrong field name passes.
 */
export function refusal(call: { method: string; path: string; search?: string; body?: unknown }): string | null {
  const parts = call.path.replace(/^.*\/api\/v1/, "").split("/");
  const matches = ENDPOINTS.filter((ep) => ep.method === call.method)
    .map((ep) => ({ ep, template: ep.path.split("/") }))
    .filter(({ template }) => template.length === parts.length && template.every((t, i) => t.startsWith("{") || t === parts[i]))
    // The most literal path wins, as it does for the routes.
    .sort((a, b) => Object.keys(a.ep.pathParams).length - Object.keys(b.ep.pathParams).length);
  if (!matches[0]) return `no operation answers ${call.method} ${call.path}`;
  const { ep, template } = matches[0];
  const query = Object.fromEntries(new URLSearchParams(call.search));
  const ignored = Object.keys(query).filter((key) => !(key in ep.query));
  if (ignored.length) return `${ep.id} ignores the query ${ignored.join(", ")}`;
  const path = Object.fromEntries(
    template.flatMap((t, i) => (t.startsWith("{") ? [[t.slice(1, -1), decodeURIComponent(parts[i])]] : []))
  );
  const parsed = ep.input.safeParse({ ...query, ...(call.body as object | undefined), ...path });
  if (parsed.success) return null;
  return `${ep.id}: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`.trim()).join("; ")}`;
}
