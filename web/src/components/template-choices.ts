/**
 * The choices behind the Templates page: searching the catalog, and suggesting
 * a project name and port that are still free. The server stays the authority;
 * these rules mirror it so the form can say what is wrong before anything is sent.
 */

export type SearchableTemplate = {
  slug: string;
  name: string;
  description: string;
  runtimeName: string;
};

/** Every word of the query has to appear somewhere in the template. */
export function filterTemplates<T extends SearchableTemplate>(templates: T[], query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return templates;
  return templates.filter((t) => {
    const text = `${t.slug} ${t.name} ${t.description} ${t.runtimeName}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** Same rule as createProject: a slug, and not one that looks like a preview or job service. */
export function isValidProjectName(name: string): boolean {
  return /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(name) && !/-(?:pv|job)-[0-9a-f]{8}$/.test(name);
}

/** 1024 to 65535, except 20000 to 29999, which previews use. */
export function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1024 && port <= 65535 && (port < 20000 || port > 29999);
}

/** `base`, or `base-2`, `base-3` and so on until one is free. */
export function suggestName(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const name = `${base.slice(0, 40 - suffix.length).replace(/-+$/, "")}${suffix}`;
    if (!taken.has(name)) return name;
  }
}

/** The template's own port, or the next one above it that no project on the server uses. */
export function suggestPort(preferred: number, used: ReadonlySet<number>): number {
  for (let port = preferred; port <= 65535; port++) {
    if (isValidPort(port) && !used.has(port)) return port;
  }
  return preferred;
}
