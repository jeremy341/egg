import { authed, handle, HttpError, ok } from "@/server/http";
import { isInstanceAdmin } from "@/server/admin-identity";
import { instanceStatus } from "@/server/instance-status";

export const GET = handle(async () => {
  const user = await authed();
  if (!(await isInstanceAdmin(user.id))) {
    throw new HttpError(403, "Only an instance administrator can read instance health.", "forbidden");
  }
  const response = ok({ checks: await instanceStatus() });
  response.headers.set("Cache-Control", "no-store");
  return response;
});
