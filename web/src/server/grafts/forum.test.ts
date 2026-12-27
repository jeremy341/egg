import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { upsertUser } from "@/server/auth/session";
import { newId } from "@/server/crypto";
import { schema } from "@/server/db";
import { createForumThread, getForumThread } from "@/server/grafts/forum";
import { useFreshDb } from "@/server/test/db";

let ctx: Awaited<ReturnType<typeof useFreshDb>>;

beforeAll(async () => {
  ctx = await useFreshDb();
});

afterAll(async () => {
  await ctx.cleanup();
});

describe("a long forum topic", () => {
  it("still shows the newest replies, oldest first", async () => {
    const userId = (await upsertUser({ id: "forum-author", name: "Author", email: null, slackId: null })).id;
    const threadId = await createForumThread(userId, { category: schema.GRAFT_FORUM_CATEGORIES[0], title: "A long topic", body: "Start" });
    await ctx.db.insert(schema.graftForumReplies).values(
      Array.from({ length: 301 }, (_, i) => ({ id: newId(), threadId, authorId: userId, body: `reply ${i}`, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)) }))
    );
    const { replies } = await getForumThread(userId, threadId);
    expect(replies).toHaveLength(300);
    expect(replies[0].body).toBe("reply 1");
    expect(replies.at(-1)?.body).toBe("reply 300");
  });
});
