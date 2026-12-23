import type { Icon } from "@phosphor-icons/react";
import {
  BookOpenTextIcon,
  HardDrivesIcon,
  ListDashesIcon,
  MoonIcon,
  PlusIcon,
  SunIcon,
  UserPlusIcon,
} from "@phosphor-icons/react";
import { findTargets, navFor } from "@/lib/nav";

/**
 * What the Find palette lists: its own actions, then everything it can jump to.
 * An action navigates or changes how Egg looks, and nothing else: nothing here
 * deploys, deletes or changes a project.
 */

export type PaletteGroup = "Actions" | "Pages" | "Projects" | "Project actions";

export type PaletteItem = {
  /** Unique across the list; two items can lead to the same page. */
  id: string;
  label: string;
  group: PaletteGroup;
  /** Extra words that find this item without being shown. */
  keywords?: string;
  icon?: Icon;
  seed?: string;
  /** Set on items that belong to one project. */
  slug?: string;
} & ({ href: string; theme?: never } | { theme: "light" | "dark"; href?: never });

type Project = { slug: string; name: string };

function actions(theme: string | undefined): PaletteItem[] {
  const next = theme === "dark" ? "light" : "dark";
  const item = (
    id: string,
    label: string,
    icon: Icon,
    keywords: string,
    target: { href: string } | { theme: "light" | "dark" }
  ): PaletteItem => ({ id: `action:${id}`, label, icon, keywords, group: "Actions", ...target });

  return [
    item("new-project", "New project", PlusIcon, "create deploy repository", { href: "/new" }),
    item("connect", "Connect a server", HardDrivesIcon, "add nest container", { href: "/connect" }),
    // Invitations are sent from inside an organisation, so this starts at the list.
    item("invite", "Invite a teammate", UserPlusIcon, "organization organisation member team share", {
      href: "/organizations",
    }),
    item("logs", "View logs", ListDashesIcon, "runtime output journal", { href: "/logs" }),
    item("docs", "Open docs", BookOpenTextIcon, "documentation help", { href: "/docs" }),
    item("theme", `Switch to ${next} theme`, next === "dark" ? MoonIcon : SunIcon, "toggle light dark mode appearance", {
      theme: next,
    }),
  ];
}

/** The pages inside a project, as its sidebar lists them. The overview is the project itself. */
function projectActions(project: Project): PaletteItem[] {
  const overview = `/projects/${project.slug}`;
  return navFor(overview)
    .items.filter((i) => i.href !== overview)
    .map((i) => ({
      id: `project-action:${i.href}`,
      label: `${project.name}: ${i.label}`,
      keywords: project.slug,
      group: "Project actions",
      icon: i.icon,
      slug: project.slug,
      href: i.href,
    }));
}

export function paletteItems(projects: Project[], theme: string | undefined): PaletteItem[] {
  const own = actions(theme);
  // These pages are already listed as actions, under clearer names.
  const covered = new Set(["/new", "/connect", "/logs", "/docs"]);
  const targets = findTargets(projects)
    .filter((t) => !covered.has(t.href))
    .map((t): PaletteItem => ({
      id: `${t.group}:${t.href}`,
      label: t.label,
      group: t.group === "Projects" ? "Projects" : "Pages",
      icon: t.icon,
      seed: t.seed,
      href: t.href,
    }));
  return [...own, ...targets, ...projects.flatMap(projectActions)];
}

/**
 * The items to show, kept together by group. With no query, project actions are
 * only those of the project being looked at, so the list does not grow with the
 * number of projects. With a query, every word of it has to match, and groups
 * with a match in a visible label come before groups matched by keyword alone.
 */
export function searchPalette(items: PaletteItem[], query: string, pathname: string): PaletteItem[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);

  if (words.length === 0) {
    const current = navFor(pathname).project?.slug;
    const of = (group: PaletteGroup) => items.filter((i) => i.group === group);
    return [
      ...of("Actions"),
      ...of("Project actions").filter((i) => i.slug === current),
      ...of("Pages"),
      ...of("Projects"),
    ];
  }

  const has = (text: string) => words.every((word) => text.toLowerCase().includes(word));
  const found = items.filter((i) => has(`${i.label} ${i.keywords ?? ""}`));
  const named = new Set(found.filter((i) => has(i.label)).map((i) => i.group));
  const groups = [...new Set(found.map((i) => i.group))].sort(
    (a, b) => Number(named.has(b)) - Number(named.has(a))
  );
  return groups.flatMap((group) => found.filter((i) => i.group === group));
}
