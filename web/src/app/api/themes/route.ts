import { NextResponse } from "next/server";
import { createTheme, listThemes } from "@/server/custom-themes";
import { authed, handle } from "@/server/http";
import { NO_STORE, readThemeBody, saveResponse } from "@/server/theme-http";

/** The signed-in person's custom themes, oldest first. Never cached. */
export const GET = handle(async () => {
  const user = await authed();
  return NextResponse.json({ themes: await listThemes(user.id) }, { headers: NO_STORE });
});

export const POST = handle(async (req) => {
  const user = await authed();
  return saveResponse(await createTheme(user.id, await readThemeBody(req)), 201);
});
