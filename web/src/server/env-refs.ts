/**
 * Named references inside deployment values borrow another value in the same
 * merged record, after the account's shared and project values have been combined.
 */
import { ENV_KEY } from "@/server/deploy/runtime";

/**
 * Expand `${NAME}` references in every string value from the same record. A `${project:<id>}`
 * token is not a name, so it stays literal here; project-references.ts resolves it after this step.
 */
export function resolveEnvReferences(values: unknown): Record<string, string> {
  if (typeof values !== "object" || values === null || Array.isArray(values)) return {};

  const source = new Map<string, string>();
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === "string") source.set(key, value);
  }

  // The depth cap bounds expansion through long reference chains, including branching ones.
  const maxReferenceDepth = 10;
  const resolveValue = (value: string, depth: number, path: Set<string>): string =>
    value.replace(/\$\{([^}]*)\}/g, (reference, name: string) => {
      if (!ENV_KEY.test(name)) return reference;
      const target = source.get(name);
      if (target === undefined || path.has(name) || depth >= maxReferenceDepth) return reference;

      const nextPath = new Set(path);
      nextPath.add(name);
      return resolveValue(target, depth + 1, nextPath);
    });

  return Object.fromEntries(
    [...source].map(([key, value]) => [key, resolveValue(value, 0, new Set([key]))])
  );
}
