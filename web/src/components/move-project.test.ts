import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {}, push: () => {} }) }));
import { connectionStatus, hasGitConnection } from "@/components/git-connection-card";
import { MoveSummary, type MovePreviewView } from "@/components/move-project";
import { OrgProjects } from "@/components/org-projects";

const text = (node: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(node).replace(/<!-- -->/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const summary = (preview: Partial<MovePreviewView>) =>
  text(createElement(MoveSummary, { destination: "Orchard", preview: { toOrgId: "o", losing: [], gaining: [], digest: "", ...preview } }));

describe("the move review", () => {
  it("names who gains and who loses access, and what full access means for variables", () => {
    const out = summary({
      gaining: [{ userId: "1", name: "Ada", before: "none", after: "admin" }],
      losing: [{ userId: "2", name: "Sam", before: "edit", after: "none" }],
    });
    expect(out).toContain("Ada: no access to full access");
    expect(out).toContain("Sam: can edit to no access");
    expect(out).toContain("reading variables that are not marked secret");
    expect(out).toContain("people outside Orchard are removed for good");
  });

  it("counts the project roles that are deleted, so nobody finds out later", () => {
    expect(summary({ removedRoles: ["a", "b"] })).toContain("2 project roles held by people outside Orchard are removed for good.");
    expect(summary({ removedRoles: ["a"] })).toContain("1 project role held by people outside Orchard is removed for good.");
  });

  it("says plainly when nobody is affected, and that personal projects keep their members", () => {
    const out = summary({ toOrgId: null });
    expect(out).toContain("Nobody’s access changes.");
    expect(out).toContain("Current members with a role on this project keep it.");
  });
});

describe("the organization's projects", () => {
  it("gives each move button the project's name", () => {
    const out = renderToStaticMarkup(createElement(OrgProjects, { myId: "me", projects: [{ id: "p", name: "Blog", ownerId: "x", ownerName: "Sam" }] }));
    expect(out).toContain('aria-expanded="false"');
    expect(text(createElement(OrgProjects, { myId: "me", projects: [{ id: "p", name: "Blog", ownerId: "x", ownerName: "Sam" }] }))).toContain("Move Blog");
    expect(out).toContain("Owned by");
  });
});

describe("the Git connection card", () => {
  const view = { provider: "gitlab" as const, repo: "a/b", currentId: null, options: [], publicAllowed: true };
  it("says when the credential belongs to someone else, and offers no card where there is none", () => {
    expect(connectionStatus({ ...view, holder: "other" })).toBe("a/b still uses a GitLab connection that belongs to someone else.");
    expect(connectionStatus({ ...view, holder: "you", currentId: "1", options: [{ id: "1", label: "Mine" }] })).toBe("a/b deploys with your GitLab connection, Mine.");
    expect(hasGitConnection({ repo: "a/b", deploymentMode: "native", prebuiltImage: null })).toBe(true);
    expect(hasGitConnection({ repo: "a/b", deploymentMode: "image", prebuiltImage: null })).toBe(false);
    expect(hasGitConnection({ repo: null, deploymentMode: "native", prebuiltImage: null })).toBe(false);
  });
});
