import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ACCOUNT_EXPORT_USER_ID_TABLES,
  ACCOUNT_EXPORT_EXCLUDED_USER_ID_TABLES,
  buildAccountExport,
  streamAccountExport,
  type AccountExportInput,
} from "./account-export";

function schemaUserIdTables(): Record<string, string> {
  const source = readFileSync(join(__dirname, "db/schema.ts"), "utf8");
  const tables: Record<string, string> = {};
  const declarations = /export const\s+(\w+)\s*=\s*sqliteTable\(\s*["']([^"']+)["']([\s\S]*?)(?=\r?\nexport const\s+\w+\s*=|$)/g;
  for (const match of source.matchAll(declarations)) {
    if (/text\(["']user_id["']\)/.test(match[3])) tables[match[1]] = match[2];
  }
  return tables;
}

describe("account export table coverage", () => {
  it("exports or documents an explicit reason for every schema table with user_id", () => {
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
      expect(exclusion.reason.trim().length, table).toBeGreaterThan(20);
    }
  });

  it("exports the sign-in kind without exposing an unprefixed provider subject", () => {
    const emptyInput = (hackClubId: string): AccountExportInput => ({
      profile: { id: "user-id", name: "Person", email: null, hackClubId, createdAt: new Date("2026-12-16T00:00:00Z") },
      servers: [], githubInstallations: [], providerConnections: [], registryCredentials: [], sshKeys: [], projects: [],
      projectMemberships: [], environmentVariables: [], sharedEnvironmentSets: [], deployments: [], domains: [],
      notificationDestinations: [], notificationRoutes: [], webhooks: [], apiTokens: [], oauthClients: [], oauthTokens: [],
      oauthRefreshTokens: [], sessions: [], auditEntries: [], organizationMemberships: [], preferences: null, themes: [],
      deletedProjects: [], instanceAdmin: null, adoptionPlans: [], announcementDismissals: [], forumVotes: [],
      greenhouseWorkspaces: [], statusPageCollections: [], statusPageCollectionMembers: [], signupInvitations: [],
    });

    expect(buildAccountExport(emptyInput("pw:credential-id")).profile).toMatchObject({ signInKind: "pw" });
    expect(buildAccountExport(emptyInput("ident!private-subject")).profile).toMatchObject({ signInKind: "hackclub" });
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
