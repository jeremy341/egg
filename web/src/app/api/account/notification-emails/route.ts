import { readJsonLimited } from "@/server/body-limit";
import { authed, handle, ok } from "@/server/http";
import { getEventEmailPrefs, setEventEmailPrefs } from "@/server/notification-emails";

/** Your own event email choices. */
export const GET = handle(async () => {
  const user = await authed();
  return ok(await getEventEmailPrefs(user.id));
});

/** Change only the kinds sent. The input is strict, so anything else is refused. */
export const PUT = handle(async (req) => {
  const user = await authed();
  return ok(await setEventEmailPrefs(user.id, await readJsonLimited(req, { fallback: {} })));
});
