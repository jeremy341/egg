export async function api<T = unknown>(
  url: string,
  init: { method?: string; body?: unknown } = {}
): Promise<T> {
  const res = await fetch(url, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers: init.body !== undefined ? { "content-type": "application/json" } : undefined,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // The server's error code lets callers react to it, such as sending someone to re-confirm.
    throw Object.assign(new Error(data?.error?.message ?? `Request failed (${res.status})`), {
      code: typeof data?.error?.code === "string" ? data.error.code : undefined,
    });
  }
  return data as T;
}

export function apiErrorCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}
