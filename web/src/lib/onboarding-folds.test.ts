import { beforeEach, describe, expect, it } from "vitest";
import { foldsAround, openFolds, reachable, summaryOf, type FoldNode } from "@/lib/onboarding-folds";

function node(tagName: string, children: FoldNode[] = [], open?: boolean): FoldNode {
  const made: FoldNode = { tagName, parentElement: null, children, open };
  for (const child of children) child.parentElement = made;
  return made;
}

describe("targets inside a closed section", () => {
  let field: FoldNode, summary: FoldNode, inner: FoldNode, outer: FoldNode;

  // Built for each test: openFolds changes the tree.
  beforeEach(() => {
    field = node("INPUT");
    summary = node("SUMMARY");
    inner = node("DETAILS", [node("SUMMARY"), field], false);
    outer = node("DETAILS", [summary, inner], false);
    node("BODY", [outer]);
  });

  it("finds every closed section around a target, innermost first", () => {
    expect(foldsAround(field)).toEqual([inner, outer]);
  });

  it("does not count a section's own summary or the section itself as folded by it", () => {
    expect(foldsAround(summary)).toEqual([]);
    expect(foldsAround(outer)).toEqual([]);
    expect(summaryOf(outer)).toBe(summary);
  });

  it("asks whether the outermost section is drawn, not the folded target", () => {
    expect(reachable(field, (el) => el === outer)).toBe(true);
    expect(reachable(field, (el) => el === field)).toBe(false);
  });

  it("opens all of them", () => {
    openFolds(field);
    expect([inner.open, outer.open]).toEqual([true, true]);
    expect(foldsAround(field)).toEqual([]);
  });
});
