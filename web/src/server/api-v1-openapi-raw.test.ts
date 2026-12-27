import { describe, expect, it } from "vitest";
import { buildOpenApi } from "@/server/api-v1-openapi";

type Op = { requestBody?: { content: object }; responses: Record<string, { content: object }> };

describe("operations that do not speak JSON", () => {
  const paths = buildOpenApi().paths as Record<string, Record<string, Op>>;

  it("describes the archive upload's gzip body", () => {
    const op = paths["/projects/{projectId}/deploy-archive"].post;
    expect(Object.keys(op.requestBody!.content)).toEqual(["application/gzip"]);
  });

  it("describes the metrics export as text", () => {
    expect(Object.keys(paths["/metrics"].get.responses["200"].content)).toEqual(["text/plain"]);
  });
});
