import { and, desc, eq, gte, lt, lte, type SQL } from "drizzle-orm";
import { describeAction } from "@/server/audit";
import { getDb, schema } from "@/server/db";
import { HttpError } from "@/server/http";

export const AUDIT_EXPORT_PAGE_SIZE = 500;
export const AUDIT_EXPORT_MAX_ROWS = 100_000;

export type AuditExportFilters = { from?: Date; to?: Date; action?: string };
export type AuditExportRow = typeof schema.auditLog.$inferSelect;
export type AuditExportEntry = { type: "row"; row: AuditExportRow } | { type: "truncated"; maxRows: number };
export type AuditExportRecord = {
  time: string;
  actorId: string | null;
  action: string;
  label: string;
  target: string | null;
  level: AuditExportRow["level"];
  detail: unknown;
};

/** Read newest first with a stable id cursor, keeping each database round trip to 500 rows. */
export async function* iterateAuditExport(
  filters: AuditExportFilters = {},
  options: { pageSize?: number; maxRows?: number } = {}
): AsyncGenerator<AuditExportEntry> {
  const pageSize = Math.min(AUDIT_EXPORT_PAGE_SIZE, Math.max(1, Math.floor(options.pageSize ?? AUDIT_EXPORT_PAGE_SIZE)));
  const maxRows = Math.min(AUDIT_EXPORT_MAX_ROWS, Math.max(0, Math.floor(options.maxRows ?? AUDIT_EXPORT_MAX_ROWS)));
  const db = await getDb();
  const log = schema.auditLog;
  const baseFilters: SQL[] = [];
  if (filters.from) baseFilters.push(gte(log.at, filters.from));
  if (filters.to) baseFilters.push(lte(log.at, filters.to));
  if (filters.action) baseFilters.push(eq(log.action, filters.action));
  let cursor: number | null = null;
  let emitted = 0;

  for (;;) {
    const remaining = maxRows - emitted;
    const take = Math.min(pageSize, Math.max(remaining, 0));
    const conditions: SQL[] = cursor === null ? baseFilters : [...baseFilters, lt(log.id, cursor)];
    if (take === 0) {
      const more = await db
        .select({ id: log.id })
        .from(log)
        .where(conditions.length ? and(...conditions) : undefined)
        .orderBy(desc(log.id))
        .limit(1);
      if (more.length) yield { type: "truncated", maxRows };
      return;
    }
    const rows: AuditExportRow[] = await db
      .select()
      .from(log)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(log.id))
      .limit(take);

    for (const row of rows) yield { type: "row", row };
    emitted += rows.length;

    if (rows.length < take) return;
    cursor = rows[rows.length - 1].id;
  }
}

/** Remove sensitive detail keys recursively, including from older or direct-written audit rows. */
export function sanitizeAuditDetail(meta: string | null): unknown {
  if (meta === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(meta);
  } catch {
    return null;
  }
  return stripSensitiveKeys(parsed);
}

function stripSensitiveKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSensitiveKeys);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !/(?:token|secret|password|key)/i.test(key))
        .map(([key, child]) => [key, stripSensitiveKeys(child)])
    );
  }
  return value;
}

export function auditExportRecord(row: AuditExportRow): AuditExportRecord {
  return {
    time: row.at.toISOString(),
    actorId: row.userId,
    action: row.action,
    label: describeAction(row.action),
    target: row.target,
    level: row.level,
    detail: sanitizeAuditDetail(row.meta),
  };
}

/** CSV quoting plus a leading apostrophe for spreadsheet formula starters. */
export function auditCsvField(value: unknown): string {
  const text = value === null || value === undefined
    ? ""
    : typeof value === "string"
      ? value
      : JSON.stringify(value) ?? "";
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export function auditCsvLine(fields: readonly unknown[]): string {
  return fields.map(auditCsvField).join(",") + "\r\n";
}

/** Yield one encoded output record at a time so the response stream can apply backpressure. */
export async function* auditExportChunks(
  format: "csv" | "ndjson",
  filters: AuditExportFilters,
  options: { pageSize?: number; maxRows?: number } = {}
): AsyncGenerator<Uint8Array> {
  const encoder = new TextEncoder();
  if (format === "csv") {
    yield encoder.encode(auditCsvLine(["time", "actor id", "action", "label", "target", "level", "detail JSON"]));
  }

  for await (const entry of iterateAuditExport(filters, options)) {
    if (entry.type === "truncated") {
      if (format === "csv") {
        yield encoder.encode(auditCsvLine([
          "# TRUNCATED", "", "", `Export stopped after ${entry.maxRows} rows`, "", "", "",
        ]));
      } else {
        yield encoder.encode(`${JSON.stringify({ type: "truncation", truncated: true, maxRows: entry.maxRows })}\n`);
      }
      continue;
    }
    const record = auditExportRecord(entry.row);
    if (format === "csv") {
      yield encoder.encode(auditCsvLine([
        record.time,
        record.actorId,
        record.action,
        record.label,
        record.target,
        record.level,
        record.detail === null ? "" : JSON.stringify(record.detail),
      ]));
    } else {
      yield encoder.encode(`${JSON.stringify(record)}\n`);
    }
  }
}

export function parseAuditExportFilters(params: URLSearchParams): { format: "csv" | "ndjson"; filters: AuditExportFilters } {
  const format = params.get("format") ?? "csv";
  if (format !== "csv" && format !== "ndjson") throw new HttpError(400, "Format must be csv or ndjson.", "validation");

  const parseDate = (name: "from" | "to"): Date | undefined => {
    const raw = params.get(name);
    if (raw === null) return undefined;
    if (raw.length > 64) throw new HttpError(400, `${name} must be a valid date.`, "validation");
    const millis = Date.parse(raw);
    if (!Number.isFinite(millis)) throw new HttpError(400, `${name} must be a valid date.`, "validation");
    return new Date(millis);
  };
  const from = parseDate("from");
  const to = parseDate("to");
  if (from && to && from > to) throw new HttpError(400, "from must be before or equal to to.", "validation");

  const rawAction = params.get("action");
  const action = rawAction?.trim() || undefined;
  if (action && action.length > 128) throw new HttpError(400, "action must be at most 128 characters.", "validation");
  return { format, filters: { from, to, action } };
}
