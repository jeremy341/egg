import { DEPLOY_STRATEGIES, type DeployStrategy } from "@/server/db/schema";

export { DEPLOY_STRATEGIES, type DeployStrategy };

export const DEPLOY_STRATEGY_LABELS: Record<DeployStrategy, string> = {
  rolling: "Rolling: start the new copy, then stop the old one",
  recreate: "Recreate: stop the old copy, then start the new one",
  blue_green: "Blue/green: run the new copy beside the old one, then switch",
};

/** Apps with volumes require recreate mode so two live copies never mount the same data. */
export function strategyRefusal(input: { strategy: DeployStrategy; hasVolume: boolean }): string | null {
  if (input.hasVolume && input.strategy !== "recreate") {
    return "This app mounts a volume, so it must use the recreate strategy. Rolling and blue/green would run two copies at once, and both would need the same volume.";
  }
  return null;
}
