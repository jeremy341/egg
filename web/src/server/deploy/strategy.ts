import { DEPLOY_STRATEGIES, type DeployStrategy } from "@/server/db/schema";

export { DEPLOY_STRATEGIES, type DeployStrategy };

/** Apps with volumes require recreate mode so two live copies never mount the same data. */
export function strategyRefusal(input: { strategy: DeployStrategy; hasVolume: boolean }): string | null {
  if (input.hasVolume && input.strategy !== "recreate") {
    return "This app mounts a volume, so it must use the recreate strategy. Rolling and blue/green would run two copies at once, and both would need the same volume.";
  }
  return null;
}
