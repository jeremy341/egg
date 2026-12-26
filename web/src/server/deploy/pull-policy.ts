import { PULL_POLICIES, type PullPolicy } from "@/server/db/schema";

export { PULL_POLICIES, type PullPolicy };

/** The `docker run --pull=` value for each policy. */
export function pullFlagFor(policy: PullPolicy): "--pull=missing" | "--pull=always" | "--pull=never" {
  switch (policy) {
    case "auto":
      return "--pull=missing";
    case "always":
      return "--pull=always";
    case "cached":
      return "--pull=never";
  }
}
