import { z } from "zod";
import { assertAccountWideToken, requireScope, tokenAllowsProject, type Principal } from "@/server/api-tokens";
import { endpoint, NOT_FOUND_NOTE, type Endpoint } from "@/server/api-v1-kit";
import {
  createStatusCollection,
  deleteStatusCollection,
  listStatusCollections,
  statusCollectionNameInput,
  statusCollectionProjectIdsInput,
  updateStatusCollection,
} from "@/server/status-collections";

const collectionIdInput = z.string().trim().min(1).max(100).describe("The collection id returned when it was created or listed.");
const projectIdsInput = statusCollectionProjectIdsInput.describe("Project ids in display order. Each project must belong to this account.");

const collectionSchema = z.object({
  id: z.string(),
  name: z.string(),
  published: z.boolean(),
  url: z.string().url().nullable().describe("Public page URL when published, otherwise null."),
  projectIds: z.array(z.string()).describe("Owned project ids in display order."),
  createdAt: z.string(),
  updatedAt: z.string(),
}).meta({ id: "StatusCollection" });

const collectionResponse = z.object({ collection: collectionSchema });
const listResponse = z.object({ collections: z.array(collectionSchema) });

export async function apiCreateStatusCollection(p: Principal, input: { name: string; projectIds?: string[] }) {
  requireScope(p, "projects:write");
  return { collection: await createStatusCollection(p.userId, input) };
}

export async function apiListStatusCollections(p: Principal) {
  requireScope(p, "projects:read");
  const collections = await listStatusCollections(p.userId);
  return { collections: collections.filter((c) => c.projectIds.every((id) => tokenAllowsProject(p, id))) };
}

export async function apiUpdateStatusCollection(
  p: Principal,
  id: string,
  input: { name?: string; projectIds?: string[]; published?: boolean }
) {
  requireScope(p, "projects:write");
  // A collection can list any of the account's projects, and this replaces or publishes that list.
  assertAccountWideToken(p);
  return { collection: await updateStatusCollection(p.userId, id, input) };
}

export async function apiDeleteStatusCollection(p: Principal, id: string) {
  requireScope(p, "projects:write");
  await deleteStatusCollection(p.userId, id);
  return { ok: true as const };
}

export const STATUS_COLLECTION_ENDPOINTS: Endpoint[] = [
  endpoint({
    id: "create_status_collection",
    method: "POST",
    path: "/status-collections",
    scope: "projects:write",
    bucket: "write",
    status: 201,
    tag: "Projects",
    summary: "Create a public status page collection",
    description:
      "Create a named collection of the token owner's projects. Supply projectIds in the order they should appear; every project must belong to this account. The page starts unpublished. Publish it later with update_status_collection.",
    body: {
      name: statusCollectionNameInput.describe("The collection name shown on its public page."),
      projectIds: projectIdsInput.optional(),
    },
    response: collectionResponse,
    errors: [400, 404],
    run: (p, i) => apiCreateStatusCollection(p, i),
  }),
  endpoint({
    id: "list_status_collections",
    method: "GET",
    path: "/status-collections",
    scope: "projects:read",
    bucket: "read",
    tag: "Projects",
    summary: "List status page collections",
    description: "List this token owner's status page collections and their project ids in display order.",
    response: listResponse,
    run: (p) => apiListStatusCollections(p),
  }),
  endpoint({
    id: "update_status_collection",
    method: "PATCH",
    path: "/status-collections/{id}",
    scope: "projects:write",
    bucket: "write",
    tag: "Projects",
    summary: "Update or publish a status page collection",
    description:
      `Change a collection name, replace its ordered project membership, or set published to true or false. Publishing returns its public URL; unpublishing removes that URL. Every project must belong to this account. ${NOT_FOUND_NOTE}`,
    pathParams: { id: collectionIdInput },
    body: {
      name: statusCollectionNameInput.optional().describe("The new public collection name."),
      projectIds: projectIdsInput.optional(),
      published: z.boolean().optional().describe("True publishes the page; false unpublishes it."),
    },
    response: collectionResponse,
    errors: [400, 404],
    // The strict update parser takes only the body fields: the path id reaches
    // it as an unknown key and would 400 every call.
    run: (p, i) => apiUpdateStatusCollection(p, i.id, { name: i.name, projectIds: i.projectIds, published: i.published }),
  }),
  endpoint({
    id: "delete_status_collection",
    method: "DELETE",
    path: "/status-collections/{id}",
    scope: "projects:write",
    bucket: "write",
    tag: "Projects",
    summary: "Delete a status page collection",
    description: `Delete one of this token owner's collections and take its public page down. ${NOT_FOUND_NOTE}`,
    pathParams: { id: collectionIdInput },
    response: z.object({ ok: z.literal(true) }),
    errors: [404],
    destructive: true,
    run: (p, i) => apiDeleteStatusCollection(p, i.id),
  }),
];
