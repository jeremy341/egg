import { describe, expect, it } from "vitest";
import { QUICK_DEFAULTS, THEME_TOKENS, deriveTokens } from "@/lib/custom-theme";
import {
  AVATARS,
  DARK_PRESET_IDS,
  DEFAULT_APPEARANCE,
  LEGACY_ACCENTS,
  LEGACY_ACCENT_PRESET,
  LIGHT_PRESET_IDS,
  PRESET_IDS,
  appearanceCookie,
  bootScript,
  characterFor,
  characterPath,
  effectivePreset,
  htmlAttributes,
  isValidBranchName,
  parseAppearance,
  presetFor,
  presetFromStored,
  serializeAppearance,
  shownName,
  themeChoiceFromLegacy,
  themeMode,
  type Appearance,
  type CustomThemes,
  type ThemeChoice,
} from "@/lib/preferences";

describe("branch names", () => {
  it.each(["main", "feature/login", "v1.0.0", "user/jo_e"])("accepts %s", (b) => {
    expect(isValidBranchName(b)).toBe(true);
  });
  it.each([
    "",
    "has space",
    "-leading-dash",
    "/lead",
    "trail/",
    "trail.",
    "a..b",
    "a//b",
    "a@{b",
    "@",
    "x.lock",
    "dir/.hidden",
    "a~b^c:d?e*f[g\\h",
    "a\u0000b",
    "x".repeat(101),
  ])("rejects %j", (b) => {
    expect(isValidBranchName(b)).toBe(false);
  });
  it("allows exactly 100 characters", () => {
    expect(isValidBranchName("x".repeat(100))).toBe(true);
  });
});

describe("characters", () => {
  it("falls back to the first for an unknown id and makes a path with one square per pixel", () => {
    expect(characterFor("nope").id).toBe("pixel-01");
    expect(characterFor(null).id).toBe("pixel-01");
    const lit = AVATARS[0].rows.join("").replace(/\./g, "").length;
    expect(characterPath(AVATARS[0].rows).split("M").length - 1).toBe(lit);
  });
});

describe("shown name", () => {
  it("prefers the display name and falls back to the Hack Club one", () => {
    expect(shownName({ displayName: "Mo" }, "Maureen Hacker")).toBe("Mo");
    expect(shownName({ displayName: null }, "Maureen Hacker")).toBe("Maureen Hacker");
    expect(shownName({ displayName: "  " }, "Maureen Hacker")).toBe("Maureen Hacker");
  });
});

describe("the egg_prefs cookie", () => {
  const a: Appearance = {
    matchDevice: false,
    lightPreset: "github-light",
    darkPreset: "nord",
    preset: "github-dark",
    density: "compact",
    reducedMotion: "reduce",
  };
  it("round-trips, and holds nothing but the appearance choices", () => {
    expect(serializeAppearance(a)).toBe("match=0&light=github-light&dark=nord&preset=github-dark&density=compact&motion=reduce");
    expect(parseAppearance(encodeURIComponent(serializeAppearance(a)))).toEqual(a);
    expect(parseAppearance(serializeAppearance({ ...a, matchDevice: true })).matchDevice).toBe(true);
  });
  it("drops unknown values and a theme in the wrong slot, and survives garbage", () => {
    expect(parseAppearance("match=1&light=github-dark&dark=github-light&preset=github-dark&x=1")).toEqual({
      matchDevice: true,
      preset: "github-dark",
    });
    expect(parseAppearance("match=1&light=solarized&preset=solarized&density=tiny")).toEqual({ matchDevice: true });
    expect(parseAppearance("%E0%A4%A")).toEqual({});
    expect(parseAppearance("")).toEqual({});
    expect(parseAppearance(null)).toEqual({});
  });
  it("reads a cookie from before light and dark themes as the choice it meant", () => {
    expect(parseAppearance("theme=dark&accent=blue&density=compact&motion=system")).toEqual({
      matchDevice: false,
      lightPreset: "github-light",
      darkPreset: "github-dark",
      preset: "github-dark",
      density: "compact",
      reducedMotion: "system",
    });
    // A preset wins over an old accent, whichever comes first.
    const nord = { matchDevice: true, lightPreset: "egg-light", darkPreset: "nord", preset: "nord" };
    expect(parseAppearance("accent=blue&preset=nord")).toEqual(nord);
    expect(parseAppearance("preset=nord&accent=blue")).toEqual(nord);
    expect(parseAppearance("accent=pink")).toEqual({});
    expect(parseAppearance("theme=neon")).toEqual({});
  });
  it("is readable by the page (not HttpOnly), Lax, one year", () => {
    const c = appearanceCookie(a, false);
    expect(c).toMatch(/^egg_prefs=/);
    expect(c).toContain("SameSite=Lax");
    expect(c).toContain("Max-Age=31536000");
    expect(c).not.toContain("HttpOnly");
    expect(c).not.toContain("Secure");
    expect(appearanceCookie(a, true)).toContain("; Secure");
  });
  it("sets attributes only for non-default choices, and always clears the old accent attribute", () => {
    expect(htmlAttributes(a)).toEqual({
      "data-theme-preset": "github-dark",
      "data-accent": null,
      "data-density": "compact",
      "data-motion": "reduce",
    });
    expect(htmlAttributes(DEFAULT_APPEARANCE, true)).toEqual({
      "data-theme-preset": null,
      "data-accent": null,
      "data-density": null,
      "data-motion": null,
    });
  });
  it("follows the device while matching: the light theme by day and the dark theme by night", () => {
    const m = { ...a, matchDevice: true };
    expect(htmlAttributes(m, false)["data-theme-preset"]).toBe("github-light");
    expect(htmlAttributes(m, true)["data-theme-preset"]).toBe("nord");
    expect(htmlAttributes({ ...m, matchDevice: false }, false)["data-theme-preset"]).toBe("github-dark");
  });
});

describe("the colour themes", () => {
  it("moves every old accent to a colour theme that exists", () => {
    for (const accent of LEGACY_ACCENTS) {
      expect(PRESET_IDS, accent).toContain(LEGACY_ACCENT_PRESET[accent]);
      expect(presetFromStored(accent), accent).toBe(LEGACY_ACCENT_PRESET[accent]);
    }
    expect(presetFromStored("nord")).toBe("nord");
    expect(presetFromStored("constructor")).toBe("egg-light");
    expect(presetFromStored(null)).toBe("egg-light");
  });
});

describe("which colour theme is shown", () => {
  const choice: ThemeChoice = { matchDevice: true, lightPreset: "vscode-light", darkPreset: "gruvbox-dark", preset: "github-light" };

  it("while matching, is the light theme for a light device and the dark theme for a dark one", () => {
    expect(effectivePreset(choice, false)).toBe("vscode-light");
    expect(effectivePreset(choice, true)).toBe("gruvbox-dark");
  });
  it("with matching off, is the fixed theme whatever the device does", () => {
    for (const preset of PRESET_IDS) {
      for (const deviceDark of [false, true]) {
        expect(effectivePreset({ ...choice, matchDevice: false, preset }, deviceDark), `${preset} ${deviceDark}`).toBe(preset);
      }
    }
  });
  it("tells next-themes system while matching, else the scheme of the fixed theme", () => {
    expect(themeMode(choice)).toBe("system");
    expect(themeMode({ matchDevice: false, preset: "nord" })).toBe("dark");
    expect(themeMode({ matchDevice: false, preset: "vscode-light" })).toBe("light");
  });
  it("reads an old Mode and accent once: light and dark become one fixed theme, system turns matching on", () => {
    expect(themeChoiceFromLegacy("light", "default")).toEqual({
      matchDevice: false,
      lightPreset: "egg-light",
      darkPreset: "egg-dark",
      preset: "egg-light",
    });
    expect(themeChoiceFromLegacy("dark", "github-dark")).toEqual({
      matchDevice: false,
      lightPreset: "github-light",
      darkPreset: "github-dark",
      preset: "github-dark",
    });
    expect(themeChoiceFromLegacy("system", "nord")).toEqual({
      matchDevice: true,
      lightPreset: "egg-light",
      darkPreset: "nord",
      preset: "nord",
    });
    // A dark theme with Mode on light gives way to Egg Light, as it used to.
    expect(themeChoiceFromLegacy("light", "gruvbox-dark").preset).toBe("egg-light");
    expect(themeChoiceFromLegacy("system", undefined)).toEqual({
      matchDevice: true,
      lightPreset: DEFAULT_APPEARANCE.lightPreset,
      darkPreset: DEFAULT_APPEARANCE.darkPreset,
      preset: DEFAULT_APPEARANCE.preset,
    });
  });
});

describe("the script that runs before paint", () => {
  function run(cookie: string, opts: { deviceDark?: boolean } = {}) {
    const attrs = new Map<string, string>();
    const classes = new Set<string>();
    const store = new Map<string, string>();
    const vars = new Map<string, string>();
    const document = {
      cookie,
      documentElement: {
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        style: { setProperty: (k: string, v: string) => vars.set(k, v) },
        classList: {
          remove: (...names: string[]) => names.forEach((n) => classes.delete(n)),
          add: (...names: string[]) => names.forEach((n) => classes.add(n)),
        },
      },
    };
    const localStorage = {
      setItem: (k: string, v: string) => store.set(k, v),
      getItem: (k: string) => store.get(k) ?? null,
    };
    const matchMedia = () => ({ matches: opts.deviceDark === true });
    new Function("document", "localStorage", "matchMedia", bootScript())(document, localStorage, matchMedia);
    return { attrs, classes, store, vars };
  }
  const cookieOf = (a: Appearance) => `egg_prefs=${encodeURIComponent(serializeAppearance(a))}`;

  it("applies the cookie to <html>, sets the class and seeds the mode for next-themes", () => {
    const { attrs, classes, store } = run(
      `a=1; egg_prefs=${encodeURIComponent("match=0&light=egg-light&dark=egg-dark&preset=github-dark&density=compact&motion=reduce")}; b=2`
    );
    expect(Object.fromEntries(attrs)).toEqual({
      "data-theme-preset": "github-dark",
      "data-density": "compact",
      "data-motion": "reduce",
    });
    expect([...classes]).toEqual(["dark"]);
    expect(store.get("theme")).toBe("dark");
  });
  it("does nothing without a cookie, and ignores values it does not know", () => {
    const none = run("other=1");
    expect(none.attrs.size + none.classes.size + none.store.size).toBe(0);
    const bad = run(`egg_prefs=${encodeURIComponent("match=maybe&preset=pink&density=tiny&motion=wild")}`);
    expect(bad.attrs.size + bad.classes.size + bad.store.size).toBe(0);
    // Unknown themes fall back to the defaults, never to a made-up attribute.
    const odd = run(`egg_prefs=${encodeURIComponent("match=0&preset=constructor")}`);
    expect(odd.attrs.size).toBe(0);
    expect([...odd.classes]).toEqual(["dark"]);
    const slot = run(`egg_prefs=${encodeURIComponent("match=1&light=nord&dark=github-light")}`, { deviceDark: true });
    expect(slot.attrs.size).toBe(0);
    expect([...slot.classes]).toEqual(["dark"]);
  });
  it("leaves the two Egg themes without an attribute", () => {
    const light = run(cookieOf(DEFAULT_APPEARANCE));
    expect(light.attrs.size).toBe(0);
    expect([...light.classes]).toEqual(["light"]);
    expect(light.store.get("theme")).toBe("system");
    const dark = run(cookieOf(DEFAULT_APPEARANCE), { deviceDark: true });
    expect(dark.attrs.size).toBe(0);
    expect([...dark.classes]).toEqual(["dark"]);
  });
  it("leaves a cookie from before light and dark themes to the app, apart from density and motion", () => {
    const { attrs, classes, store } = run(`egg_prefs=${encodeURIComponent("theme=dark&accent=blue&density=compact&motion=system")}`);
    expect(Object.fromEntries(attrs)).toEqual({ "data-density": "compact" });
    expect(classes.size + store.size).toBe(0);
  });
  it("shows the same colour theme and class as effectivePreset for every choice and device", () => {
    for (const matchDevice of [true, false]) {
      for (const lightPreset of LIGHT_PRESET_IDS) {
        for (const darkPreset of DARK_PRESET_IDS) {
          for (const preset of PRESET_IDS) {
            for (const deviceDark of [false, true]) {
              const a: Appearance = { ...DEFAULT_APPEARANCE, matchDevice, lightPreset, darkPreset, preset };
              const shown = effectivePreset(a, deviceDark);
              const want = shown === "egg-light" || shown === "egg-dark" ? undefined : shown;
              const { attrs, classes, store } = run(cookieOf(a), { deviceDark });
              const label = `${matchDevice ? "match" : "fixed"} ${lightPreset} ${darkPreset} ${preset} ${deviceDark ? "dark" : "light"} device`;
              expect(attrs.get("data-theme-preset"), label).toBe(want);
              expect([...classes], label).toEqual([presetFor(shown).scheme]);
              expect(store.get("theme"), label).toBe(themeMode(a));
            }
          }
        }
      }
    }
  });
  describe("custom themes", () => {
    const darkId = "custom:0123456789abcdef";
    const lightId = "custom:fedcba9876543210";
    const darkTokens = deriveTokens(QUICK_DEFAULTS.dark, "dark");
    const lightTokens = deriveTokens(QUICK_DEFAULTS.light, "light");
    const customs: CustomThemes = {
      [darkId]: { scheme: "dark", tokens: darkTokens },
      [lightId]: { scheme: "light", tokens: lightTokens },
    };
    const choice = (over: Partial<Appearance>): Appearance => ({ ...DEFAULT_APPEARANCE, matchDevice: false, ...over });
    const cookie = (value: string) => `egg_prefs=${encodeURIComponent(value)}`;

    it("sets every colour as a --ct-<n> variable, the attribute and the class, for a fixed custom theme", () => {
      const { attrs, classes, store, vars } = run(cookie(serializeAppearance(choice({ preset: darkId }), customs)));
      expect(vars.size).toBe(THEME_TOKENS.length);
      THEME_TOKENS.forEach((name, i) => expect(vars.get(`--ct-${i}`), name).toBe(darkTokens[name]));
      expect(attrs.get("data-theme-preset")).toBe("custom");
      expect([...classes]).toEqual(["dark"]);
      expect(store.get("theme")).toBe("dark");
      const light = run(cookie(serializeAppearance(choice({ preset: lightId }), customs)));
      expect([...light.classes]).toEqual(["light"]);
      expect(light.vars.get("--ct-0")).toBe(lightTokens[THEME_TOKENS[0]]);
    });

    it("picks the custom theme for the device while matching, and the built-in one for the other side", () => {
      const a = choice({ matchDevice: true, lightPreset: lightId, darkPreset: "nord" });
      const day = run(cookie(serializeAppearance(a, customs)), { deviceDark: false });
      expect(day.attrs.get("data-theme-preset")).toBe("custom");
      expect(day.vars.size).toBe(THEME_TOKENS.length);
      expect([...day.classes]).toEqual(["light"]);
      expect(day.store.get("theme")).toBe("system");
      const night = run(cookie(serializeAppearance(a, customs)), { deviceDark: true });
      expect(night.attrs.get("data-theme-preset")).toBe("nord");
      expect(night.vars.size).toBe(0);
    });

    // The cookie is text the person (or a script on another page of this site) can edit, so every value is checked.
    const withValue = (index: number, value: string) => {
      const pairs = THEME_TOKENS.map((name, i) => `${i}:${i === index ? value : darkTokens[name]}`).join(",");
      return cookie(`match=0&light=egg-light&dark=egg-dark&preset=${darkId}&density=comfortable&motion=system&t_${darkId.slice(7)}=d,${pairs}`);
    };

    it.each([
      "#fff;background:url(x)",
      "url(https://example.com/x.png)",
      "red",
      "#12345",
      "#fff}body{display:none",
      " #fff",
      "",
    ])("sets nothing from a cookie with the value %j, and shows the default dark theme", (bad) => {
      const { attrs, classes, vars } = run(withValue(7, bad));
      expect(vars.size).toBe(0);
      expect(attrs.has("data-theme-preset")).toBe(false);
      expect([...classes]).toEqual(["dark"]);
    });

    it("sets nothing when the set is not exactly the tokens: too few, too many, a repeated or out-of-range position", () => {
      const ok = THEME_TOKENS.map((name, i) => `${i}:${darkTokens[name]}`);
      const head = `match=0&preset=${darkId}&t_${darkId.slice(7)}=d`;
      for (const list of [
        ok.slice(1),
        [...ok, `${THEME_TOKENS.length}:#fff`],
        [...ok.slice(0, -1), "0:#fff"],
        [...ok.slice(0, -1), "99:#fff"],
        [...ok.slice(0, -1), "-1:#fff"],
        [...ok.slice(0, -1), "x:#fff"],
        [...ok.slice(0, -1), "51#fff"],
      ]) {
        const { attrs, vars } = run(cookie(`${head},${list.join(",")}`));
        expect(vars.size).toBe(0);
        expect(attrs.has("data-theme-preset")).toBe(false);
      }
    });

    it("only runs for an id of the right shape, and only in the slot of its own scheme", () => {
      const pairs = THEME_TOKENS.map((name, i) => `${i}:${darkTokens[name]}`).join(",");
      const odd = run(cookie(`match=0&preset=custom:../../x&t_../../x=d,${pairs}`));
      expect(odd.vars.size).toBe(0);
      expect(odd.attrs.size).toBe(0);
      // A dark custom theme in the light slot is ignored: the light default shows.
      const slot = run(cookie(`match=1&light=${darkId}&dark=egg-dark&t_${darkId.slice(7)}=d,${pairs}`), { deviceDark: false });
      expect(slot.vars.size).toBe(0);
      expect(slot.attrs.has("data-theme-preset")).toBe(false);
      expect([...slot.classes]).toEqual(["light"]);
    });

    it("never sets a property but --ct-<n>, whatever the cookie says", () => {
      const names = new Set<string>();
      const { vars } = run(cookie(serializeAppearance(choice({ preset: darkId }), customs)));
      for (const k of vars.keys()) names.add(k);
      expect([...names].every((k) => /^--ct-\d{1,2}$/.test(k))).toBe(true);
    });

    it("shows the default for the scheme when the cookie names the theme but not its colours (too big for the cookie)", () => {
      const named = serializeAppearance(choice({ preset: darkId }), customs, 100);
      expect(named).toContain(`t_${darkId.slice(7)}=d`);
      expect(named).not.toContain("0:#");
      const dark = run(cookie(named));
      expect(dark.vars.size).toBe(0);
      expect(dark.attrs.has("data-theme-preset")).toBe(false);
      expect([...dark.classes]).toEqual(["dark"]);
      const light = run(cookie(serializeAppearance(choice({ preset: lightId }), customs, 100)));
      expect([...light.classes]).toEqual(["light"]);
      expect(light.vars.size).toBe(0);
    });
  });
});
