import { isInstanceAdmin } from "@/server/admin-identity";
import { AUDIT_EXPORT_MAX_ROWS, auditExportChunks, parseAuditExportFilters } from "@/server/audit-export";
import { enforceExportRate } from "@/server/export-csv-data";
import { authed, handle, HttpError } from "@/server/http";

export const GET = handle(async (req) => {
  const user = await authed();
  if (!(await isInstanceAdmin(user.id))) {
    throw new HttpError(403, "Only an instance administrator can export the audit log.", "forbidden");
  }
  enforceExportRate(user.id);
  const { format, filters } = parseAuditExportFilters(req.nextUrl.searchParams);
  const iterator = auditExportChunks(format, filters);
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() { await iterator.return(undefined); },
  });
  const extension = format === "csv" ? "csv" : "ndjson";
  return new Response(body, {
    headers: {
      "content-type": format === "csv" ? "text/csv; charset=utf-8" : "application/x-ndjson; charset=utf-8",
      "content-disposition": `attachment; filename="audit.${extension}"`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "x-export-max-rows": String(AUDIT_EXPORT_MAX_ROWS),
    },
  });
});
