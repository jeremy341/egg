export async function api<T = unknown>(
  url: string,
  init: { method?: string; body?: unknown } = {}
): Promise<T> {
  const res = await fetch(url, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers: init.body !== undefined ? { "content-type": "application/json" } : undefined,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const data = await res.json().catch(() => undefined);
  if (!res.ok) {
    // The server's error code lets callers react to it, such as sending someone to re-confirm.
    throw Object.assign(new Error(data?.error?.message ?? `Request failed (${res.status})`), {
      code: typeof data?.error?.code === "string" ? data.error.code : undefined,
    });
  }
  if (data !== undefined) return data as T;
  if (res.status === 204) return {} as T;
  // A proxy page or a cut-off body is not a success: the caller must not report one.
  throw new Error("The server's answer could not be read. Reload the page to check whether it worked.");
}

export function apiErrorCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}
