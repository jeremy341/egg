import { is } from "drizzle-orm";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import { loadAccountExportInput } from "@/server/account-export-data";
import { schema } from "@/server/db";
import { createOrganization } from "@/server/organizations";
import { useFreshDb } from "@/server/test/db";
import {
  ACCOUNT_EXPORT_USER_ID_TABLES,
  ACCOUNT_EXPORT_EXCLUDED_USER_ID_TABLES,
  buildAccountExport,
  streamAccountExport,
  type AccountExportInput,
} from "./account-export";

/** Schema export name -> database table name, for every schema table with a user_id column. */
function schemaUserIdTables(): Record<string, string> {
  const tables: Record<string, string> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (!is(value, SQLiteTable)) continue;
    const config = getTableConfig(value);
    if (config.columns.some((column) => column.name === "user_id")) tables[key] = config.name;
  }
  return tables;
}

describe("account export table coverage", () => {
  it("exports or explicitly excludes every schema table with user_id", () => {
    const schemaTables = schemaUserIdTables();
    const exported = ACCOUNT_EXPORT_USER_ID_TABLES;
    const excluded = ACCOUNT_EXPORT_EXCLUDED_USER_ID_TABLES;

    expect(exported).toMatchObject(Object.fromEntries(
      Object.entries(exported).map(([key]) => [key, schemaTables[key]])
    ));
    expect(Object.keys({ ...exported, ...excluded }).sort()).toEqual(Object.keys(schemaTables).sort());
    expect(Object.keys(exported).filter((key) => key in excluded)).toEqual([]);
    for (const [table, exclusion] of Object.entries(excluded)) {
      expect(exclusion.table, table).toBe(schemaTables[table]);
    }
  });

  it("exports the sign-in kind without exposing an unprefixed provider subject", () => {
    const emptyInput = (hackClubId: string): AccountExportInput => ({
      profile: { id: "user-id", name: "Person", email: null, hackClubId, createdAt: new Date("2026-12-16T00:00:00Z") },
      servers: [], githubInstallations: [], providerConnections: [], registryCredentials: [], databases: [], sshKeys: [], projects: [],
      projectMemberships: [], environmentVariables: [], sharedEnvironmentSets: [], deployments: [], domains: [],
      notificationDestinations: [], notificationRoutes: [], webhooks: [], apiTokens: [], oauthClients: [], oauthTokens: [],
      oauthRefreshTokens: [], sessions: [], passkeys: [], auditEntries: [], organizationMemberships: [], organizationInvitations: [], preferences: null, themes: [],
      deletedProjects: [], instanceAdmin: null, adoptionPlans: [], announcementDismissals: [], forumVotes: [],
      greenhouseWorkspaces: [], statusPageCollections: [], statusPageCollectionMembers: [], signupInvitations: [],
    });

    expect(buildAccountExport(emptyInput("pw:credential-id")).profile).toMatchObject({ signInKind: "pw" });
    expect(buildAccountExport(emptyInput("ident!private-subject")).profile).toMatchObject({ signInKind: "hackclub" });
  });

  it("exports invitations the account sent or accepted without including other invitations or token hashes", async () => {
    const { db, cleanup } = await useFreshDb();
    try {
      const createdAt = new Date("2026-12-16T00:00:00Z");
      const expiresAt = new Date("2026-12-23T00:00:00Z");
      await db.insert(schema.users).values([
        { id: "self", hackClubId: "self", name: "Self", createdAt },
        { id: "other", hackClubId: "other", name: "Other", createdAt },
      ]);
      const { id: orgId } = await createOrganization("other", "Export team", createdAt);
      await db.insert(schema.invitations).values([
        { id: "sent", orgId, email: "recipient@example.test", role: "member", invitedBy: "self", tokenHash: "hash-sent", createdAt, updatedAt: createdAt, expiresAt },
        { id: "accepted", orgId, email: "self@example.test", role: "guest", invitedBy: "other", acceptedBy: "self", acceptedAt: createdAt, tokenHash: "hash-accepted", createdAt, updatedAt: createdAt, expiresAt },
        { id: "unrelated", orgId, email: "unrelated@example.test", role: "guest", invitedBy: "other", tokenHash: "hash-unrelated", createdAt, updatedAt: createdAt, expiresAt },
      ]);

      const exported = buildAccountExport(await loadAccountExportInput("self"));
      expect(exported.organizationInvitations).toEqual([
        { id: "sent", organizationId: orgId, email: "recipient@example.test", role: "member", createdAt: createdAt.toISOString(), expiresAt: expiresAt.toISOString(), acceptedAt: null, cancelledAt: null },
        { id: "accepted", organizationId: orgId, email: "self@example.test", role: "guest", createdAt: createdAt.toISOString(), expiresAt: expiresAt.toISOString(), acceptedAt: createdAt.toISOString(), cancelledAt: null },
      ]);
    } finally {
      await cleanup();
    }
  });

  it("streams one valid JSON document in bounded chunks", async () => {
    const document = { schemaVersion: 1, data: "🥚".repeat(10_000) };
    const reader = streamAccountExport(document).getReader();
    const decoder = new TextDecoder();
    let text = "";
    let chunks = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks++;
      expect(value.byteLength).toBeLessThanOrEqual(16_384);
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();

    expect(chunks).toBeGreaterThan(1);
    expect(JSON.parse(text)).toEqual(document);
  });
});
