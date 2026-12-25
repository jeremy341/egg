import { describe, expect, it } from "vitest";
import { domainServerId } from "@/lib/domain-server";

const servers = [{ id: "s1" }, { id: "s2" }];
const projects = [{ id: "p2", serverId: "s2" }];

describe("domainServerId", () => {
  it("adds a project's domain on that project's server", () => {
    expect(domainServerId(projects, "p2", "s1", servers)).toBe("s2");
  });

  it("uses the chosen server without a project, and the first one before any choice", () => {
    expect(domainServerId(projects, "", "s2", servers)).toBe("s2");
    expect(domainServerId(projects, "", "", servers)).toBe("s1");
  });
});
