/**
 * `${project:<id>}` in an env value stands for another app's internal address: 127.0.0.1 and the
 * port its live production release listens on. It is resolved at deploy time, for production only,
 * and only when the app's owner can already view the other app on the same server. Only the address
 * and port are read from the other app; its env values and secrets are never touched.
 *
 * Reach is limited by the host. Native apps listen on 0.0.0.0 and container apps publish their port
 * on 127.0.0.1, so a native app can reach either. A container app cannot reach 127.0.0.1 of its host,
 * so a container app with a reference fails its deploy rather than starting with an address it cannot use.
 */
import { and, eq } from "drizzle-orm";
import { getDb, schema } from "@/server/db";
import { resolveProjectAccess } from "@/server/permissions";

/** The reference token. The id is the other app's id, a UUID. */
export const PROJECT_REFERENCE = /\$\{project:([A-Za-z0-9-]{1,64})\}/g;

export type ReferenceConsumer = {
  id: string;
  userId: string;
  serverId: string;
  deploymentMode: string;
};

export type ReferenceResolution = {
  /** The whole env with every reference replaced. Values without a reference are unchanged. */
  env: Record<string, string>;
  /** Why a reference cannot be used. Any problem fails the deploy. */
  problems: string[];
  /** Lines for the deploy log. Names and addresses only, never values. */
  notes: string[];
};

function replaceReferences(env: Record<string, string>, replace: (id: string) => string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).map(([key, value]) => [key, value.replace(PROJECT_REFERENCE, (_, id: string) => replace(id))])
  );
}

/**
 * Replace every project reference in `env` for a deploy of `consumer`. Previews get an empty value
 * for each reference: a pull request never learns another app's address. Production checks, at the
 * time of the deploy, that the owner can view the other app, that it is on the same server, that it
 * has not been stopped, and that it has a live production release.
 */
export async function resolveProjectReferences(
  consumer: ReferenceConsumer,
  env: Record<string, string>,
  kind: "production" | "preview"
): Promise<ReferenceResolution> {
  const referenced = new Set<string>();
  for (const value of Object.values(env)) for (const match of value.matchAll(PROJECT_REFERENCE)) referenced.add(match[1]);
  if (referenced.size === 0) return { env: { ...env }, problems: [], notes: [] };

  if (kind === "preview") {
    return {
      env: replaceReferences(env, () => ""),
      problems: [],
      notes: ["Project references are empty in previews: a pull request does not get another app's address."],
    };
  }

  const problems: string[] = [];
  const notes: string[] = [];
  const addresses = new Map<string, string>();
  const unusable = (id: string, reason: string) => problems.push(`The reference to ${id}: ${reason}`);
  if (consumer.deploymentMode !== "native") {
    for (const id of referenced) {
      unusable(id, "this app runs in a container, which cannot reach another app on the server's 127.0.0.1. Only an app that runs directly on the server can use a reference.");
    }
    return { env: replaceReferences(env, () => ""), problems, notes };
  }

  const db = await getDb();
  for (const id of referenced) {
    // The same message for "no such app" and "not yours to see", so a reference cannot probe for apps.
    const access = await resolveProjectAccess(consumer.userId, id);
    const target = access.view
      ? await db
          .select({ name: schema.projects.name, serverId: schema.projects.serverId, stoppedAt: schema.projects.stoppedAt })
          .from(schema.projects)
          .where(eq(schema.projects.id, id))
          .get()
      : undefined;
    if (!target) {
      unusable(id, "does not name an app that this app's owner can view.");
      continue;
    }
    if (target.serverId !== consumer.serverId) {
      unusable(id, `${target.name} is on another server. A reference reaches only an app on the same server.`);
      continue;
    }
    if (target.stoppedAt) {
      unusable(id, `${target.name} is stopped. Start it, then deploy again.`);
      continue;
    }
    const live = await db
      .select({ port: schema.deployments.port })
      .from(schema.deployments)
      .where(and(eq(schema.deployments.projectId, id), eq(schema.deployments.env, "production"), eq(schema.deployments.isCurrent, true)))
      .get();
    if (!live || live.port <= 0) {
      unusable(id, `${target.name} has no live production release to connect to. Deploy it first.`);
      continue;
    }
    const address = `127.0.0.1:${live.port}`;
    addresses.set(id, address);
    notes.push(`A project reference connects to ${target.name} at ${address}.`);
  }

  if (problems.length > 0) return { env: replaceReferences(env, () => ""), problems, notes };
  return { env: replaceReferences(env, (id) => addresses.get(id) ?? ""), problems, notes };
}
