import { describe, expect, it } from "vitest";
import { dockerActivationScript } from "@/server/deploy/remote";

describe("dockerActivationScript", () => {
  it("fails closed when the create command does not stage a container name", () => {
    expect(() =>
      dockerActivationScript({
        unit: "egg-demo.service",
        container: "egg-demo",
        candidate: "egg-demo-next",
        create: "docker create --name=egg-demo egg-demo:abc12345",
      })
    ).toThrow();
  });
});
