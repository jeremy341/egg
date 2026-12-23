export async function readJsonObject<T extends Record<string, unknown> = Record<string, unknown>>(
  response: Response
): Promise<T> {
  const body: unknown = await response.json();
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new TypeError("Expected a JSON object response.");
  }
  return body as T;
}
