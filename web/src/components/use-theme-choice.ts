"use client";

import { useCallback } from "react";
import { useTheme } from "next-themes";
import { useOptionalAccount } from "@/components/account-context";
import { applyAppearance, currentCustomThemes, readAppearance, savePreferences, storeAppearance } from "@/components/appearance";
import { THEMES, themeMode, type Appearance } from "@/lib/preferences";

/** Keep the app class, prepaint cookie and signed-in preference in sync. */
export function useThemeChoice() {
  const { theme, resolvedTheme, setTheme: setNextTheme } = useTheme();
  const signedIn = useOptionalAccount() !== null;

  const setTheme = useCallback(
    (value: string) => {
      if (!(THEMES as readonly string[]).includes(value)) return;
      const now = readAppearance();
      const change: Partial<Appearance> =
        value === "system"
          ? { matchDevice: true }
          : { matchDevice: false, preset: value === "light" ? now.lightPreset : now.darkPreset };
      const next = storeAppearance(change);
      setNextTheme(themeMode(next, currentCustomThemes()));
      // The colour theme shown depends on the choice, so it is applied again with it.
      applyAppearance(next);
      // The look is already applied; a failed save only means this device keeps the choice to itself.
      if (signedIn) void savePreferences(change).catch(() => {});
    },
    [setNextTheme, signedIn]
  );

  return { theme, resolvedTheme, setTheme };
}
