import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { open } from "@/server/crypto";
import { schema } from "@/server/db";
import { upsertUser } from "@/server/auth/session";
import {
  MAX_BUILD_SECRETS,
  buildSecretEnv,
  buildSecretsForDeploy,
  deleteBuildSecretForUser,
  listBuildSecretsForUser,
  receivesBuildSecrets,
  setBuildSecretForUser,
} from "@/server/build-secrets";
import { buildSecretFlags } from "@/server/deploy/docker-target";
import { dockerfileBuildStep } from "@/server/deploy/container-build";
import { createProject } from "@/server/projects";
import { createServer } from "@/server/servers";
import { useFreshDb } from "@/server/test/db";

const SECRET = "npm_build-secret-value-5d1e9a3c7b2f8e04";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;
let owner: Awaited<ReturnType<typeof upsertUser>>;
let stranger: Awaited<ReturnType<typeof upsertUser>>;
let project: Awaited<ReturnType<typeof createProject>>;

beforeAll(async () => {
  ctx = await useFreshDb();
  owner = await upsertUser({ id: "build-secret-owner", name: "Owner", email: null, slackId: null });
  stranger = await upsertUser({ id: "build-secret-stranger", name: "Stranger", email: null, slackId: null });
  const server = await createServer(owner.id, "build-secret-nest");
  project = await createProject(owner.id, {
    serverId: server.id,
    name: "Build secrets",
    repoUrl: "https://github.com/example/build-secrets",
    runtime: "node",
    port: 4321,
  });
});
afterAll(async () => ctx.cleanup());

describe("build secrets: who receives them", () => {
  it("reaches only a production Dockerfile build, never a preview or another deploy mode", () => {
    expect(receivesBuildSecrets("dockerfile", "production")).toBe(true);
    expect(receivesBuildSecrets("dockerfile", "preview")).toBe(false);
    expect(receivesBuildSecrets("image", "production")).toBe(false);
    expect(receivesBuildSecrets("native", "production")).toBe(false);
    expect(receivesBuildSecrets(null, "production")).toBe(false);
  });

  it("puts values only in the build environment under a prefixed name, never under their own name", () => {
    expect(buildSecretEnv([{ name: "NPM_TOKEN", value: SECRET }])).toEqual({ EGG_BUILD_SECRET_NPM_TOKEN: SECRET });
  });
});

describe("build secrets: the docker build", () => {
  it("passes each secret as a BuildKit env source, never its value", () => {
    expect(buildSecretFlags(["NPM_TOKEN", "A_B"])).toEqual([
      "--secret", "id=A_B,env=EGG_BUILD_SECRET_A_B",
      "--secret", "id=NPM_TOKEN,env=EGG_BUILD_SECRET_NPM_TOKEN",
    ]);
    expect(buildSecretFlags(["NPM_TOKEN"]).join(" ")).not.toContain(SECRET);
  });

  it("refuses a name that could smuggle shell text into the command instead of dropping it", () => {
    expect(() => buildSecretFlags(["NPM;rm -rf /"])).toThrow(/Invalid build secret name/);
  });

  it("turns on BuildKit only when there are secrets, and leaves the build command alone otherwise", () => {
    const plain = dockerfileBuildStep({ image: "egg/app:1", dockerfilePath: "Dockerfile" }).command;
    expect(plain).toBe("docker build -t 'egg/app:1' -f 'Dockerfile' .");
    const withSecret = dockerfileBuildStep({
      image: "egg/app:1",
      dockerfilePath: "Dockerfile",
      buildSecretNames: ["NPM_TOKEN"],
    }).command;
    expect(withSecret).toBe(
      "DOCKER_BUILDKIT=1 docker build --secret id=NPM_TOKEN,env=EGG_BUILD_SECRET_NPM_TOKEN -t 'egg/app:1' -f 'Dockerfile' ."
    );
    expect(withSecret).not.toContain(SECRET);
  });
});

describe("build secrets: storage and the API service", () => {
  it("seals each value to its project and name, and lists names only", async () => {
    await setBuildSecretForUser(owner.id, project.id, "NPM_TOKEN", SECRET);
    const rows = await ctx.db.select().from(schema.projectBuildSecrets).where(eq(schema.projectBuildSecrets.projectId, project.id));
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(SECRET);
    expect(open(rows[0].valueEnc, `build-secret:${project.id}:NPM_TOKEN`)).toBe(SECRET);
    // The same ciphertext does not open under another name or another project.
    expect(() => open(rows[0].valueEnc, `build-secret:${project.id}:OTHER`)).toThrow();
    expect(() => open(rows[0].valueEnc, "env:" + project.id + ":NPM_TOKEN:production")).toThrow();

    const listed = await listBuildSecretsForUser(owner.id, project.id);
    expect(listed.map((s) => s.name)).toEqual(["NPM_TOKEN"]);
    expect(JSON.stringify(listed)).not.toContain(SECRET);
    expect(listed[0]).not.toHaveProperty("value");
    expect(listed[0]).not.toHaveProperty("valueEnc");
  });

  it("gives a deploy the opened value for production only through its own function", async () => {
    expect(await buildSecretsForDeploy(project.id)).toEqual([{ name: "NPM_TOKEN", value: SECRET }]);
  });

  it("keeps other accounts out: a stranger cannot read, set or remove the secrets", async () => {
    await expect(listBuildSecretsForUser(stranger.id, project.id)).rejects.toMatchObject({ status: 404 });
    await expect(setBuildSecretForUser(stranger.id, project.id, "EVIL", "x")).rejects.toMatchObject({ status: 404 });
    await expect(deleteBuildSecretForUser(stranger.id, project.id, "NPM_TOKEN")).rejects.toMatchObject({ status: 404 });
    expect((await listBuildSecretsForUser(owner.id, project.id)).map((s) => s.name)).toEqual(["NPM_TOKEN"]);
  });

  it("refuses an invalid name, and a value that is empty", async () => {
    await expect(setBuildSecretForUser(owner.id, project.id, "1BAD", "x")).rejects.toThrow();
    await expect(setBuildSecretForUser(owner.id, project.id, "NPM-TOKEN", "x")).rejects.toThrow();
    await expect(setBuildSecretForUser(owner.id, project.id, "OK_NAME", "")).rejects.toThrow();
  });

  it("caps the count, but replacing an existing name is not a new slot", async () => {
    for (let i = 1; i < MAX_BUILD_SECRETS; i++) await setBuildSecretForUser(owner.id, project.id, `FILL_${i}`, "v");
    await setBuildSecretForUser(owner.id, project.id, "NPM_TOKEN", "replaced");
    await expect(setBuildSecretForUser(owner.id, project.id, "ONE_TOO_MANY", "v")).rejects.toMatchObject({ status: 400 });
    expect(await buildSecretsForDeploy(project.id)).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "NPM_TOKEN", value: "replaced" })])
    );
  });

  it("deletes one secret, and 404s when the name is not there", async () => {
    await deleteBuildSecretForUser(owner.id, project.id, "NPM_TOKEN");
    await expect(deleteBuildSecretForUser(owner.id, project.id, "NPM_TOKEN")).rejects.toMatchObject({ status: 404 });
    expect((await buildSecretsForDeploy(project.id)).some((s) => s.name === "NPM_TOKEN")).toBe(false);
  });
});
