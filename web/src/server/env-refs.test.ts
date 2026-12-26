import { describe, expect, it } from "vitest";
import { resolveEnvReferences } from "./env-refs";

describe("resolveEnvReferences", () => {
  it("expands braced references inside surrounding text", () => {
    expect(
      resolveEnvReferences({
        DATABASE_URL: "postgres://user:${PASSWORD}@${DB_HOST}:${_port2}/app",
        PASSWORD: "p$ssword",
        DB_HOST: "db.internal",
        _port2: "5432",
      })
    ).toEqual({
      DATABASE_URL: "postgres://user:p$ssword@db.internal:5432/app",
      PASSWORD: "p$ssword",
      DB_HOST: "db.internal",
      _port2: "5432",
    });
  });

  it("leaves bare dollar names literal", () => {
    expect(resolveEnvReferences({ VALUE: "$HOME $TOKEN https://host/$path" })).toEqual({
      VALUE: "$HOME $TOKEN https://host/$path",
    });
  });

  it("resolves recursively regardless of record order without mutating the input", () => {
    const forward = { A: "${B}", B: "${C}", C: "x" };
    const reverse = { C: "x", B: "${C}", A: "${B}" };

    const resolved = resolveEnvReferences(forward);
    expect(resolved).not.toBe(forward);
    expect(forward).toEqual({ A: "${B}", B: "${C}", C: "x" });
    expect(resolved).toEqual({ A: "x", B: "x", C: "x" });
    expect(resolveEnvReferences(reverse)).toEqual({ A: "x", B: "x", C: "x" });
  });

  it("keeps missing and malformed references literal", () => {
    expect(
      resolveEnvReferences({
        VALUE: "${MISSING} ${BAD-NAME} ${1BAD} ${}",
        "BAD-NAME": "hidden",
        "1BAD": "hidden too",
      })
    ).toEqual({
      VALUE: "${MISSING} ${BAD-NAME} ${1BAD} ${}",
      "BAD-NAME": "hidden",
      "1BAD": "hidden too",
    });
  });

  it("terminates two-key cycles and leaves their unresolved references literal", () => {
    expect(resolveEnvReferences({ A: "${B}", B: "${A}" })).toEqual({ A: "${A}", B: "${B}" });
  });

  it("leaves project references literal for the project resolver to replace", () => {
    expect(resolveEnvReferences({ API_URL: "http://${project:7f3a-api}/v1" })).toEqual({
      API_URL: "http://${project:7f3a-api}/v1",
    });
  });

  it("leaves self-references literal instead of growing them", () => {
    expect(resolveEnvReferences({ A: "${A}${A}" })).toEqual({ A: "${A}${A}" });
  });

  it("stops resolving a chain at the depth cap", () => {
    expect(
      resolveEnvReferences({
        A0: "${A1}",
        A1: "${A2}",
        A2: "${A3}",
        A3: "${A4}",
        A4: "${A5}",
        A5: "${A6}",
        A6: "${A7}",
        A7: "${A8}",
        A8: "${A9}",
        A9: "${A10}",
        A10: "${A11}",
        A11: "resolved",
      }).A0
    ).toBe("${A11}");
  });

  it("uses only own string values as targets", () => {
    const values = Object.assign(Object.create({ INHERITED: "hidden" }), {
      VALUE: "${INHERITED} ${NON_STRING}",
      NON_STRING: 42,
    });

    expect(resolveEnvReferences(values)).toEqual({ VALUE: "${INHERITED} ${NON_STRING}" });
  });

  it("returns an empty record for non-record and empty input", () => {
    expect(resolveEnvReferences(null)).toEqual({});
    expect(resolveEnvReferences("not a record")).toEqual({});
    expect(resolveEnvReferences(["not a record"])).toEqual({});
    expect(resolveEnvReferences({})).toEqual({});
  });

  it("surfaces failures while reading environment values", () => {
    const failure = new Error("unreadable");
    const values = Object.defineProperty({}, "VALUE", {
      enumerable: true,
      get() {
        throw failure;
      },
    });

    expect(() => resolveEnvReferences(values)).toThrow(failure);
  });
});
