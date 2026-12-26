import type { NextRequest } from "next/server";

type Fields = Record<string, string>;

/**
 * Confidential clients may authenticate with HTTP Basic instead of sending the
 * secret in the body. Values in the Basic header are form-urlencoded per RFC 6749.
 */
export function basicCredentials(req: NextRequest, fields: Fields): Fields {
  if (fields.client_secret !== undefined) return fields;
  const header = req.headers.get("authorization");
  if (!header?.startsWith("Basic ")) return fields;
  try {
    const decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    if (colon < 0) return fields;
    const id = decodeURIComponent(decoded.slice(0, colon));
    const secret = decodeURIComponent(decoded.slice(colon + 1));
    if (!id) return fields;
    return { ...fields, client_id: fields.client_id ?? id, client_secret: secret };
  } catch {
    return fields;
  }
}
