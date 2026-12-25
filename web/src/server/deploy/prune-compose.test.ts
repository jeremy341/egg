import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeConfigFiles } from "@/server/deploy/container-build";
import { currentLink, releaseDir } from "@/server/deploy/layout";
import { prepareDirs, pruneReleases } from "@/server/deploy/remote";
import { NestSession, shellQuote } from "@/server/ssh/connection";
import { generateServerKey } from "@/server/ssh/keys";
import { linuxTestHostAvailable, startMockSsh, type MockSsh } from "@/server/test/mock-ssh";

let mock: MockSsh;
let session: NestSession;

describe.skipIf(!linuxTestHostAvailable())("pruning resolved Compose files", () => {
  beforeAll(async () => {
    const key = generateServerKey("prune-compose");
    mock = await startMockSsh({ authorizedKeys: [key.publicKey] });
    session = await NestSession.connect({ host: "127.0.0.1", port: mock.port, username: "test", privateKey: key.privateKey, pinnedHostKey: mock.hostKeyFingerprint });
  });
  afterAll(async () => {
    session?.close();
    await mock?.stop();
  });

  it("keeps the files of kept, live and building releases, which a rollback reads", async () => {
    const slug = "compose-prune";
    const [kept, live, building, pruned] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    expect((await session.script(prepareDirs(mock.home, slug))).code).toBe(0);
    for (const id of [kept, live, building, pruned]) {
      const files = composeConfigFiles(mock.home, slug, id);
      expect((await session.exec(`mkdir -p ${shellQuote(releaseDir(mock.home, slug, id))} && touch ${shellQuote(files.json)} ${shellQuote(files.canonical)}`)).code).toBe(0);
    }
    await session.exec(`ln -sfn ${shellQuote(releaseDir(mock.home, slug, live))} ${shellQuote(currentLink(mock.home, slug))}`);

    const res = await session.script(pruneReleases(mock.home, slug, [kept], [building]));
    expect(res.code, res.stderr).toBe(0);

    const left = (await session.exec(`ls ${shellQuote(`${mock.home}/.egg/${slug}/incoming`)}`)).stdout.split("\n").filter(Boolean);
    expect(left.sort()).toEqual(
      [kept, live, building].flatMap((id) => [`${id}.compose.json`, `${id}.compose.yaml`]).sort()
    );
  }, 60_000);
});
