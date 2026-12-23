import { requireScope } from "@/server/api-tokens";
import { projectIdInput } from "@/server/api-v1-kit";
import { authenticate } from "@/server/api-v1-http";
import { enforceApiRate } from "@/server/api-v1";
import { DEPLOYMENT_COLUMNS, csvFilename, toCsv } from "@/server/export-csv";
import { csvResponse, exportDeployments } from "@/server/export-csv-data";
import { handle, zodToHttp } from "@/server/http";

type Ctx = { params: Promise<{ projectId: string }> };

/** CSV export uses the v1 bearer auth and spends the SSH allowance for long reads. */
export const GET = handle<Ctx>(
  async (req, { params }) => {
    const principal = await authenticate(req);
    enforceApiRate(principal, "ssh");
    requireScope(principal, "deployments:read");
    const parsed = projectIdInput.safeParse((await params).projectId);
    if (!parsed.success) throw zodToHttp(parsed.error);
    const { slug, rows, truncated } = await exportDeployments(principal.userId, parsed.data);
    return csvResponse(toCsv(rows, DEPLOYMENT_COLUMNS), csvFilename(`${slug}-deployments`, new Date()), truncated);
  },
  { skipOriginCheck: true }
);
