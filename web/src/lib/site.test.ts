import { describe, expect, it } from "vitest";
import { serverAddress } from "@/lib/site";

describe("serverAddress", () => {
  it("shows a Nest container as its hackclub.app name", () => {
    expect(serverAddress({ host: "hackclub.app", nestUsername: "sam-r" })).toBe("sam-r.hackclub.app");
  });

  it("shows any other server the way someone would type it into ssh", () => {
    expect(serverAddress({ host: "vps.example.com", nestUsername: "deploy" })).toBe("deploy@vps.example.com");
  });

  it("does not treat a host that only contains hackclub.app as Nest", () => {
    expect(serverAddress({ host: "evil-hackclub.app", nestUsername: "x" })).toBe("x@evil-hackclub.app");
  });
});
