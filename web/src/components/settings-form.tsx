"use client";

import { useEffect, useId, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTheme } from "next-themes";
import { api } from "@/components/api";
import {
  applyAppearance,
  currentCustomThemes,
  deviceIsDark,
  forgetCustomTheme,
  rememberCustomThemes,
  savePreferences,
  storeAppearance,
} from "@/components/appearance";
import { CustomThemesSection } from "@/components/custom-themes";
import { DisplaySettings } from "@/components/display-settings";
import { useServerForm } from "@/components/kept-page-state";
import { Segmented } from "@/components/segmented";
import { Card } from "@/components/settings-ui";
import { CharacterAvatar } from "@/components/ui/character-avatar";
import { Input } from "@/components/ui/input";
import { ANALYTICS_FEATURES, ANALYTICS_FEATURE_LABELS, type AnalyticsFeatureKey } from "@/lib/analytics-defaults";
import type { CustomThemeView } from "@/lib/custom-theme";
import {
  AVATARS,
  PRESETS,
  effectivePreset,
  isValidBranchName,
  themeMode,
  type Appearance,
  type DarkPreset,
  type Density,
  type LightPreset,
  type Motion,
  type PresetDef,
  type Preferences,
  type Preset,
} from "@/lib/preferences";
import { cn } from "@/lib/utils";

type Group = "profile" | "appearance" | "deploys" | "analytics" | "preferences";
type Message = { group: Group; tone: "saved" | "error"; text: string };

const NAME_MAX = 40;

/** One labelled control with an optional hint. Left aligned, label above. */
function Field({
  label,
  htmlFor,
  hint,
  hintId,
  error,
  errorId,
  children,
}: {
  label: string;
  htmlFor: string;
  hint?: React.ReactNode;
  hintId?: string;
  error?: string | null;
  errorId?: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <label htmlFor={htmlFor} className="mb-1.5 block font-medium tracking-[-0.02em]">
        {label}
      </label>
      {children}
      {error ? (
        <p id={errorId} className="mt-1.5 text-label text-destructive">
          {error}
        </p>
      ) : null}
      {hint ? (
        <p id={hintId} className="mt-1.5 max-w-[60ch] text-label text-muted-foreground">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

/** A group of related controls under one legend. */
function Fieldset({ legend, hint, hintId, children }: { legend: string; hint?: string; hintId?: string; children: React.ReactNode }) {
  return (
    <fieldset aria-describedby={hint ? hintId : undefined} className="min-w-0">
      <legend className="mb-1.5 font-medium tracking-[-0.02em]">{legend}</legend>
      {children}
      {hint ? (
        <p id={hintId} className="mt-1.5 max-w-[60ch] text-label text-muted-foreground">
          {hint}
        </p>
      ) : null}
    </fieldset>
  );
}

/** Native radios (so the arrow keys and the group name work) drawn as tiles. */
const tile =
  "flex h-full flex-col items-start gap-2 rounded-md bg-background p-2.5 max-sm:p-2 shadow-border-base transition-[box-shadow] duration-(--dur-fast) hover:shadow-border-hover peer-checked:shadow-[0_0_0_2px_var(--foreground)] peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--ds-focus-color)] max-sm:min-h-10";

const LIGHT_PRESETS = PRESETS.filter((p) => p.scheme === "light");
const DARK_PRESETS = PRESETS.filter((p) => p.scheme === "dark");
const APPEARANCE_KEYS = ["matchDevice", "lightPreset", "darkPreset", "preset", "density", "reducedMotion"] as const;

/** A custom theme as a picker tile: the same four colours a built-in theme shows. */
function customDef(t: CustomThemeView): PresetDef {
  return {
    id: t.preset,
    label: t.name,
    scheme: t.scheme,
    swatch: { page: t.tokens["ds-background-200"], surface: t.tokens["ds-background-100"], text: t.tokens.foreground, primary: t.tokens.primary },
  };
}
const TILE_GRID = "grid grid-cols-2 gap-2 sm:max-w-[640px] sm:grid-cols-4";

/** One theme as a radio tile: the four-colour preview, its name, and Light or Dark. */
function ThemeTile({
  name,
  preset,
  checked,
  onSelect,
}: {
  name: string;
  preset: PresetDef;
  checked: boolean;
  onSelect: () => void;
}) {
  return (
    <label className="touch-target relative block min-w-0 cursor-pointer">
      <input type="radio" name={name} value={preset.id} checked={checked} onChange={onSelect} className="peer sr-only" />
      <span className={tile}>
        <span
          aria-hidden="true"
          className="flex h-9 w-full items-end gap-1 rounded-[4px] p-1 shadow-border-base"
          style={{ background: preset.swatch.page }}
        >
          <span className="h-full flex-1 rounded-[2px]" style={{ background: preset.swatch.surface }} />
          <span className="size-2 shrink-0 rounded-full" style={{ background: preset.swatch.text }} />
          <span className="size-2 shrink-0 rounded-full" style={{ background: preset.swatch.primary }} />
        </span>
        <span className="flex w-full min-w-0 flex-col">
          <span className="line-clamp-2 text-label font-medium break-words">{preset.label}</span>
          <span className="text-caption text-muted-foreground">{preset.scheme === "dark" ? "Dark" : "Light"}</span>
        </span>
      </span>
    </label>
  );
}

export function SettingsForm({
  initial,
  hackClubName,
  customThemes = [],
}: {
  initial: Preferences;
  /** The person's own colour themes. They sit in the theme picker beside the built-in ones. */
  customThemes?: readonly CustomThemeView[];
  /** Shown as the fallback when no display name is set. */
  hackClubName: string;
}) {
  const router = useRouter();
  const { setTheme } = useTheme();
  const [, startTransition] = useTransition();
  // This page is kept while hidden, so choices follow newer props and each save sends only what changed.
  const stored = useServerForm<Preferences>(initial);
  const { form: prefs, setForm: setPrefs } = stored;
  const [themes, setThemes] = useState<readonly CustomThemeView[]>(customThemes);
  // The page needs the colours of every theme that could be picked, to apply it and to write the cookie.
  useEffect(() => rememberCustomThemes(themes), [themes]);
  const lightList: PresetDef[] = [...LIGHT_PRESETS, ...themes.filter((t) => t.scheme === "light").map(customDef)];
  const darkList: PresetDef[] = [...DARK_PRESETS, ...themes.filter((t) => t.scheme === "dark").map(customDef)];
  const [message, setMessage] = useState<Message | null>(null);
  const drafts = useServerForm({ name: initial.displayName ?? "", branch: initial.defaultBranch ?? "" });
  const { name: nameDraft, branch: branchDraft } = drafts.form;
  const setNameDraft = (name: string) => drafts.setForm((d) => ({ ...d, name }));
  const setBranchDraft = (branch: string) => drafts.setForm((d) => ({ ...d, branch }));
  const [nameError, setNameError] = useState<string | null>(null);
  const [branchError, setBranchError] = useState<string | null>(null);
  const saving = useRef(0);
  const ids = useId();
  const showNameId = `${ids}-show-name`;

  /** Save one or more fields. The look is applied before the answer comes back. */
  async function change(group: Group, patch: Partial<Preferences>, opts: { refresh?: boolean } = {}) {
    const before = prefs;
    /** The analytics switches are merged one by one, here as on the server, so a patch names only one. */
    const merge = (p: Preferences): Preferences => ({
      ...p,
      ...patch,
      analyticsDefaults: { ...p.analyticsDefaults, ...patch.analyticsDefaults },
    });
    setPrefs(merge);
    const look: Partial<Appearance> = {};
    for (const key of APPEARANCE_KEYS) if (patch[key] !== undefined) Object.assign(look, { [key]: patch[key] });
    if (Object.keys(look).length > 0) {
      const appearance = storeAppearance(look);
      applyAppearance(appearance);
      // next-themes puts the light or dark class on the page, and follows the device while matching.
      setTheme(themeMode(appearance, currentCustomThemes()));
    }
    const ticket = ++saving.current;
    try {
      const saved = await savePreferences(patch);
      if (ticket === saving.current) {
        setPrefs((p) => ({ ...p, ...saved }));
        stored.markSaved(saved);
        const at = new Date().toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
        setMessage({ group, tone: "saved", text: `Saved at ${at}` });
      }
      if (opts.refresh) startTransition(() => router.refresh());
      return true;
    } catch (err) {
      const text = err instanceof Error ? err.message : "Could not save";
      // Appearance already changed on this device; the account keeps the old value.
      const accountOnly =
        patch.displayName !== undefined ||
        patch.showNamePublic !== undefined ||
        patch.defaultBranch !== undefined ||
        patch.avatar !== undefined ||
        patch.analyticsDefaults !== undefined;
      setMessage({
        group,
        tone: "error",
        text: accountOnly
          ? `Not saved. ${text}`
          : `Not saved to your account. ${text} The change still applies on this device.`,
      });
      if (accountOnly) {
        setPrefs((p) => ({
          ...p,
          displayName: before.displayName,
          showNamePublic: before.showNamePublic,
          defaultBranch: before.defaultBranch,
          avatar: before.avatar,
          analyticsDefaults: before.analyticsDefaults,
        }));
      }
      return false;
    }
  }

  async function commitName() {
    const next = nameDraft.trim();
    if (next.length > NAME_MAX) {
      setNameError(`Use ${NAME_MAX} characters or fewer.`);
      return;
    }
    setNameError(null);
    if (next === (prefs.displayName ?? "")) return;
    const ok = await change("profile", { displayName: next === "" ? null : next }, { refresh: true });
    if (ok) drafts.markSaved({ name: nameDraft });
    else setNameError("That name was not accepted.");
  }

  async function commitBranch() {
    const next = branchDraft.trim();
    if (next !== "" && !isValidBranchName(next)) {
      setBranchError("That is not a valid git branch name. Use letters, digits, / . _ - and no spaces.");
      return;
    }
    setBranchError(null);
    if (next === (prefs.defaultBranch ?? "")) return;
    const ok = await change("deploys", { defaultBranch: next === "" ? null : next });
    if (ok) drafts.markSaved({ branch: branchDraft });
    else setBranchError("That branch name was not accepted.");
  }

  /** After a custom theme is saved, changed or deleted: take the choice the account now holds and show it. */
  async function syncChoice() {
    try {
      const { preferences } = await api<{ preferences: Preferences }>("/api/preferences");
      const choice = {
        lightPreset: preferences.lightPreset,
        darkPreset: preferences.darkPreset,
        preset: preferences.preset,
      };
      setPrefs((p) => ({ ...p, ...choice }));
      stored.markSaved(choice);
      const appearance = storeAppearance(choice);
      applyAppearance(appearance);
      setTheme(themeMode(appearance, currentCustomThemes()));
    } catch {
      // The page keeps what it shows; the next load takes the account's choice.
    }
  }

  function themeSaved(theme: CustomThemeView, created: boolean) {
    setThemes((list) => (list.some((t) => t.id === theme.id) ? list.map((t) => (t.id === theme.id ? theme : t)) : [...list, theme]));
    rememberCustomThemes([theme]);
    if (created) {
      // A new theme is chosen straight away: in its own slot while matching the device, else as the theme.
      const pick: Partial<Preferences> = prefs.matchDevice
        ? theme.scheme === "light"
          ? { lightPreset: theme.preset }
          : { darkPreset: theme.preset }
        : { preset: theme.preset };
      void change("appearance", pick);
    } else {
      void syncChoice();
    }
  }

  function themeDeleted(id: string) {
    setThemes((list) => list.filter((t) => t.id !== id));
    forgetCustomTheme(`custom:${id}`);
    void syncChoice();
  }

  const shown = prefs.displayName?.trim() || hackClubName;
  /** Turning matching off keeps the theme that is showing now, so the page does not change under the person. */
  function setMatchDevice(on: boolean) {
    void change("appearance", on ? { matchDevice: true } : { matchDevice: false, preset: effectivePreset(prefs, deviceIsDark()) });
  }

  /** The footer of a group: a quiet hint, and a live region for the result. */
  const footer = (group: Group) => (
    <>
      <p className="text-label text-muted-foreground">Changes save as you make them.</p>
      <p
        role="status"
        className={cn(
          "tabular text-label",
          message?.group === group && message.tone === "error" ? "text-destructive" : "text-muted-foreground"
        )}
      >
        {message?.group === group ? message.text : ""}
      </p>
    </>
  );

  const nameId = `${ids}-name`;
  const matchId = `${ids}-match`;
  const branchId = `${ids}-branch`;

  return (
    <div className="space-y-6">
      <Card
        id="profile-heading"
        title="Profile"
        description={`Shown in the menu and on your account page. Not used in any address, and two people can share a name. Without one, Egg shows your sign-in name (${hackClubName}).`}
        footer={footer("profile")}
      >
        <div className="space-y-6">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void commitName();
            }}
          >
            <Field
              label="Display name"
              htmlFor={nameId}
              hint={`Up to ${NAME_MAX} characters. Leave it empty to use your sign-in name.`}
              hintId={`${nameId}-hint`}
              error={nameError}
              errorId={`${nameId}-error`}
            >
              <Input
                id={nameId}
                name="displayName"
                value={nameDraft}
                maxLength={NAME_MAX * 2}
                autoComplete="nickname"
                placeholder={hackClubName}
                aria-invalid={nameError ? true : undefined}
                aria-describedby={nameError ? `${nameId}-error ${nameId}-hint` : `${nameId}-hint`}
                onChange={(e) => {
                  setNameDraft(e.target.value);
                  if (nameError) setNameError(null);
                }}
                onBlur={() => void commitName()}
                className="sm:max-w-[360px]"
              />
            </Field>
          </form>

          <div>
            <label htmlFor={showNameId} className="flex min-h-11 cursor-pointer items-start gap-3 py-1">
              <input
                id={showNameId}
                type="checkbox"
                role="switch"
                name="showNamePublic"
                className="mt-1"
                checked={prefs.showNamePublic}
                aria-describedby={`${showNameId}-hint`}
                onChange={(e) => void change("profile", { showNamePublic: e.target.checked }, { refresh: true })}
              />
              <span className="min-w-0 font-medium tracking-[-0.02em]">Show my name on public pages</span>
            </label>
            <p id={`${showNameId}-hint`} className="max-w-[60ch] pl-7 text-label text-muted-foreground">
              Public status pages and the Egg homepage show your display name. With this off they say &ldquo;Someone&rdquo;.
              Your sign-in name is never shown on public pages.
            </p>
          </div>

          <Fieldset legend="Character" hint="A small pixel character beside your name. There are no uploads." hintId={`${ids}-char-hint`}>
            {/* Fewer columns on a narrow phone or with larger text, so the longest name stays inside its tile. */}
            <div className="grid grid-cols-[repeat(auto-fill,minmax(4.5rem,1fr))] gap-2 sm:max-w-[26.25rem] sm:grid-cols-4">
              {AVATARS.map((a) => (
                <label key={a.id} className="touch-target relative block min-w-0 cursor-pointer">
                  <input
                    type="radio"
                    name="avatar"
                    value={a.id}
                    checked={prefs.avatar === a.id}
                    onChange={() => void change("profile", { avatar: a.id }, { refresh: true })}
                    className="peer sr-only"
                  />
                  <span className={tile}>
                    <CharacterAvatar id={a.id} size={32} />
                    <span className="max-w-full text-label max-sm:text-[12px]">{a.label}</span>
                  </span>
                </label>
              ))}
            </div>
          </Fieldset>

          <p className="flex items-center gap-2 text-label text-muted-foreground">
            <CharacterAvatar id={prefs.avatar} size={20} />
            <span>
              You will appear as <span className="font-medium text-foreground">{shown}</span>.
            </span>
          </p>
        </div>
      </Card>

      <Card
        id="appearance-heading"
        title="Appearance"
        description="Theme, spacing and reading. Changes apply straight away. Theme and density follow you to other devices."
        footer={footer("appearance")}
      >
        <div className="space-y-6">
          <div>
            <label htmlFor={matchId} className="flex min-h-11 cursor-pointer items-start gap-3 py-1">
              <input
                id={matchId}
                type="checkbox"
                role="switch"
                name="matchDevice"
                className="mt-1"
                checked={prefs.matchDevice}
                aria-describedby={`${matchId}-hint`}
                onChange={(e) => setMatchDevice(e.target.checked)}
              />
              <span className="min-w-0 font-medium tracking-[-0.02em]">Match my device</span>
            </label>
            <p id={`${matchId}-hint`} className="max-w-[60ch] pl-7 text-label text-muted-foreground">
              Use one theme when your device is light and another when it is dark. Choose each below.
            </p>
          </div>

          {prefs.matchDevice ? (
            <>
              <Fieldset legend="Light theme">
                <div className={TILE_GRID}>
                  {lightList.map((p) => (
                    <ThemeTile
                      key={p.id}
                      name="light-theme"
                      preset={p}
                      checked={prefs.lightPreset === p.id}
                      onSelect={() => void change("appearance", { lightPreset: p.id as LightPreset })}
                    />
                  ))}
                </div>
              </Fieldset>
              <Fieldset legend="Dark theme">
                <div className={TILE_GRID}>
                  {darkList.map((p) => (
                    <ThemeTile
                      key={p.id}
                      name="dark-theme"
                      preset={p}
                      checked={prefs.darkPreset === p.id}
                      onSelect={() => void change("appearance", { darkPreset: p.id as DarkPreset })}
                    />
                  ))}
                </div>
              </Fieldset>
            </>
          ) : (
            <Fieldset legend="Colour theme">
              <div className="space-y-4">
                {(
                  [
                    ["light", "Light themes", lightList],
                    ["dark", "Dark themes", darkList],
                  ] as const
                ).map(([key, title, list]) => (
                  <div key={key} role="group" aria-labelledby={`${ids}-group-${key}`}>
                    <p id={`${ids}-group-${key}`} className="mb-1.5 text-label text-muted-foreground">
                      {title}
                    </p>
                    <div className={TILE_GRID}>
                      {list.map((p) => (
                        <ThemeTile
                          key={p.id}
                          name="theme-preset"
                          preset={p}
                          checked={prefs.preset === p.id}
                          onSelect={() => void change("appearance", { preset: p.id as Preset })}
                        />
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </Fieldset>
          )}
          <p className="-mt-3 max-w-[60ch] text-label text-muted-foreground">
            A theme sets every colour in the signed-in pages together: backgrounds, cards, borders, text, links, buttons,
            the selected item, the focus ring and the status colours. The public site always keeps the Egg look. Themes
            marked &ldquo;Inspired by&rdquo; take their colours from well-known palettes; they are not made or endorsed by those projects.
            VS Code Dark+ and Light+ use VS Code&rsquo;s own colours.
          </p>

          <CustomThemesSection themes={themes} onSaved={themeSaved} onDeleted={themeDeleted} />

          <Fieldset legend="Density" hint="Compact tightens the project and deployment lists." hintId={`${ids}-density-hint`}>
            <Segmented<Density>
              label="Density"
              value={prefs.density}
              onChange={(density) => void change("appearance", { density })}
              options={[
                { value: "comfortable", label: "Comfortable" },
                { value: "compact", label: "Compact" },
              ]}
            />
          </Fieldset>

          <DisplaySettings />
        </div>
      </Card>

      <Card
        id="deploys-heading"
        title="Deploys"
        description="Defaults for new projects. They never change a project that already exists."
        footer={footer("deploys")}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void commitBranch();
          }}
        >
          <Field
            label="Default branch"
            htmlFor={branchId}
            hint="Pre-filled as the production branch when you add a project from a repository URL. Repositories you pick from GitHub keep their own default branch."
            hintId={`${branchId}-hint`}
            error={branchError}
            errorId={`${branchId}-error`}
          >
            <Input
              id={branchId}
              name="defaultBranch"
              value={branchDraft}
              maxLength={120}
              placeholder="main"
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              aria-invalid={branchError ? true : undefined}
              aria-describedby={branchError ? `${branchId}-error ${branchId}-hint` : `${branchId}-hint`}
              onChange={(e) => {
                setBranchDraft(e.target.value);
                if (branchError) setBranchError(null);
              }}
              onBlur={() => void commitBranch()}
              className="font-mono sm:max-w-[360px]"
            />
          </Field>
        </form>
      </Card>

      <Card
        id="analytics-heading"
        title="Analytics defaults"
        description="The features a project starts with when you first turn analytics on for it. Every one is off unless you switch it on here; projects that already have analytics are not changed."
        footer={footer("analytics")}
      >
        <fieldset className="min-w-0">
          <legend className="sr-only">Analytics features a new project starts with</legend>
          <div className="divide-y">
            {ANALYTICS_FEATURES.map((key: AnalyticsFeatureKey) => {
              const info = ANALYTICS_FEATURE_LABELS[key];
              const id = `${ids}-analytics-${key}`;
              return (
                <label key={key} htmlFor={id} className="flex min-h-11 cursor-pointer items-start gap-3 py-2.5">
                  <input
                    id={id}
                    type="checkbox"
                    name={`analytics-${key}`}
                    className="mt-1"
                    checked={prefs.analyticsDefaults[key] === true}
                    onChange={(e) =>
                      void change("analytics", { analyticsDefaults: { [key]: e.target.checked } })
                    }
                  />
                  <span className="min-w-0">
                    <span className="block">{info.title}</span>
                    <span className="block max-w-[60ch] text-label text-muted-foreground">{info.sentence}</span>
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>
      </Card>

      <Card
        id="preferences-heading"
        title="Preferences"
        description="How much the interface moves."
        footer={footer("preferences")}
      >
        <Fieldset
          legend="Motion"
          hint="Device follows your system setting. Reduce turns animation off. Allow keeps transitions even if your device asks for less; some entrance effects stay off."
          hintId={`${ids}-motion-hint`}
        >
          <Segmented<Motion>
            label="Motion"
            value={prefs.reducedMotion}
            onChange={(reducedMotion) => void change("preferences", { reducedMotion })}
            options={[
              { value: "system", label: "Device" },
              { value: "reduce", label: "Reduce" },
              { value: "no-preference", label: "Allow" },
            ]}
          />
        </Fieldset>
      </Card>
    </div>
  );
}
