import { describe, expect, it } from "vitest";
import { CUBES, ENTRANCE_SECONDS, isSoftwareRenderer, pixelRatio, poseOf, spring } from "./hero-egg-pose";

describe("hero egg pose", () => {
  it("has one cube per filled cell and leaves the highlight empty", () => {
    expect(CUBES).toHaveLength(23);
    expect(CUBES.some((c) => c.id === "1-2")).toBe(false);
    expect(new Set(CUBES.map((c) => c.id)).size).toBe(CUBES.length);
  });

  it("settles every cube at its place once the entrance is over", () => {
    for (const cube of CUBES) {
      const pose = poseOf(cube, ENTRANCE_SECONDS, 0);
      expect(pose.position).toEqual(cube.home);
      // A turn of zero can come out as -0, which toEqual tells apart from 0.
      for (const turn of Object.values(pose.rotation)) expect(Math.abs(turn)).toBe(0);
      expect(pose.scale).toBe(1);
    }
  });

  it("starts every cube hidden and away from its place", () => {
    for (const cube of CUBES) {
      const pose = poseOf(cube, 0, 0);
      expect(pose.scale).toBe(0);
      expect(pose.position).not.toEqual(cube.home);
    }
  });

  it("opens a little when scrolled away and never past that", () => {
    const cube = CUBES[0]!;
    const rest = poseOf(cube, ENTRANCE_SECONDS, 0).position;
    const away = poseOf(cube, ENTRANCE_SECONDS, 1).position;
    const clamped = poseOf(cube, ENTRANCE_SECONDS, 5).position;
    expect(away).not.toEqual(rest);
    expect(clamped).toEqual(away);
  });

  it("springs from 0 to 1, passing the target once", () => {
    expect(spring(0)).toBe(0);
    expect(spring(2)).toBe(1);
    expect(Math.max(...[0.2, 0.3, 0.4, 0.5].map(spring))).toBeGreaterThan(1);
  });

  it("caps the pixel ratio and spots software rendering", () => {
    expect(pixelRatio(3, 100, 100)).toBe(2);
    expect(pixelRatio(2, 3000, 3000)).toBeLessThan(1);
    expect(isSoftwareRenderer("Google SwiftShader")).toBe(true);
    expect(isSoftwareRenderer("NVIDIA GeForce RTX")).toBe(false);
  });
});
