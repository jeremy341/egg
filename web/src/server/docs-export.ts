import { DOCS_NAV, getSection } from "@/app/(docs)/docs/_data/nav";
import { SUMMARIES } from "@/app/(docs)/docs/_data/summaries";

type HtmlText = { kind: "text"; value: string };
type HtmlElement = { kind: "element"; tag: string; attrs: Record<string, string>; children: HtmlNode[] };
type HtmlNode = HtmlText | HtmlElement;

const VOID_ELEMENTS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const BLOCK_ELEMENTS = new Set([
  "article",
  "blockquote",
  "details",
  "div",
  "footer",
  "header",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "ul",
]);

const ENTITIES: Record<string, string> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: '"',
};

function decodeEntities(value: string): string {
  return value.replace(/&(#x[\da-f]+|#\d+|amp|apos|gt|lt|nbsp|quot);/gi, (match, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
    }
    if (entity.startsWith("#")) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
    return ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function parseAttributes(source: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const pattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  for (const match of source.matchAll(pattern)) {
    attrs[match[1].toLowerCase()] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attrs;
}

/** Parse React's static markup without adding a runtime HTML parser dependency. */
function parseHtml(html: string): HtmlElement {
  const root: HtmlElement = { kind: "element", tag: "root", attrs: {}, children: [] };
  const stack = [root];
  const tokens = /<!--[\s\S]*?-->|<\/?[A-Za-z][^>]*>|[^<]+/g;

  for (const match of html.matchAll(tokens)) {
    const token = match[0];
    if (token.startsWith("<!--")) continue;

    const closing = token.match(/^<\/([A-Za-z][\w:-]*)\s*>$/);
    if (closing) {
      const tag = closing[1].toLowerCase();
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === tag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const opening = token.match(/^<([A-Za-z][\w:-]*)\b/);
    if (!opening) {
      if (!token.startsWith("<")) stack[stack.length - 1].children.push({ kind: "text", value: token });
      continue;
    }

    const tag = opening[1].toLowerCase();
    const attrSource = token.slice(opening[0].length, token.endsWith("/>") ? -2 : -1);
    const element: HtmlElement = { kind: "element", tag, attrs: parseAttributes(attrSource), children: [] };
    stack[stack.length - 1].children.push(element);
    if (!VOID_ELEMENTS.has(tag) && !token.endsWith("/>")) stack.push(element);
  }

  return root;
}

function isElement(node: HtmlNode): node is HtmlElement {
  return node.kind === "element";
}

function isSkipped(node: HtmlElement): boolean {
  return (
    node.attrs["aria-hidden"] === "true" ||
    ["button", "script", "style", "svg"].includes(node.tag) ||
    (node.tag === "a" && node.attrs["aria-label"]?.startsWith("Link to ") === true)
  );
}

function plainText(node: HtmlNode): string {
  if (node.kind === "text") return decodeEntities(node.value);
  if (isSkipped(node)) return "";
  if (node.tag === "br") return "\n";
  return node.children.map(plainText).join("");
}

function inlineCode(value: string): string {
  const tick = String.fromCharCode(96);
  const longest = Math.max(0, ...[...value.matchAll(/`+/g)].map((match) => match[0].length));
  const delimiter = tick.repeat(Math.max(1, longest + 1));
  const padded = value.startsWith(" ") || value.endsWith(" ") || value.startsWith(tick) || value.endsWith(tick);
  return delimiter + (padded ? " " : "") + value + (padded ? " " : "") + delimiter;
}

function fencedCode(value: string): string {
  const tick = String.fromCharCode(96);
  const longest = Math.max(0, ...[...value.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = tick.repeat(Math.max(3, longest + 1));
  const body = value.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  return fence + "\n" + body + "\n" + fence;
}

function markdownDocHref(href: string): string {
  const match = href.match(/^\/docs\/([^/?#]+)([?#].*)?$/);
  if (!match || !getSection(decodeURIComponent(match[1]))) return href;
  return docsMarkdownPath(decodeURIComponent(match[1])) + (match[2] ?? "");
}

function escapeLinkText(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\[/g, "\\[").replace(/\]/g, "\\]");
}

function escapeLinkTarget(value: string): string {
  return value.replace(/\\/g, "%5C").replace(/[()]/g, (char) => (char === "(" ? "%28" : "%29")).replace(/\s/g, "%20");
}

function childrenMarkdown(children: HtmlNode[]): string {
  let output = "";
  let previousWasBlock = false;

  for (const child of children) {
    const rendered = renderNode(child);
    if (!rendered) continue;
    const isBlock = isElement(child) && BLOCK_ELEMENTS.has(child.tag);
    if (output && (previousWasBlock || isBlock) && !output.endsWith("\n\n")) output += "\n\n";
    output += rendered;
    previousWasBlock = isBlock;
  }

  return output;
}

function renderList(node: HtmlElement): string {
  const items = node.children.filter((child): child is HtmlElement => isElement(child) && child.tag === "li");
  const ordered = node.tag === "ol";

  return items
    .map((item, index) => {
      const text = childrenMarkdown(item.children).trim();
      const lines = text.split("\n");
      const marker = ordered ? String(index + 1) + ". " : "- ";
      return marker + (lines[0] ?? "") + (lines.length > 1 ? "\n" + lines.slice(1).map((line) => "    " + line).join("\n") : "");
    })
    .join("\n");
}

function tableRows(node: HtmlElement): HtmlElement[][] {
  const rows: HtmlElement[][] = [];
  const visit = (child: HtmlNode) => {
    if (!isElement(child)) return;
    if (child.tag === "tr") {
      rows.push(child.children.filter((cell): cell is HtmlElement => isElement(cell) && (cell.tag === "th" || cell.tag === "td")));
      return;
    }
    for (const nested of child.children) visit(nested);
  };
  visit(node);
  return rows;
}

function renderTable(node: HtmlElement): string {
  const rows = tableRows(node);
  if (rows.length === 0) return "";

  const renderRow = (cells: HtmlElement[]) =>
    "| " +
    cells
      .map((cell) => childrenMarkdown(cell.children).trim().replace(/\s*\n\s*/g, " <br> ").replace(/\|/g, "\\|"))
      .join(" | ") +
    " |";
  const header = rows[0];
  const separator = "| " + header.map(() => "---").join(" | ") + " |";
  return [renderRow(header), separator, ...rows.slice(1).map(renderRow)].join("\n");
}

function renderHeader(node: HtmlElement): string {
  const heading = node.children.find((child): child is HtmlElement => isElement(child) && child.tag === "h1");
  const lead = node.children.filter((child): child is HtmlElement => {
    if (!isElement(child) || child.tag !== "p") return false;
    return !/^Page \d+ of \d+$/.test(plainText(child).trim());
  });
  return [heading, ...lead].filter((child): child is HtmlElement => child !== undefined).map(renderNode).join("\n\n");
}

function renderHeading(node: HtmlElement): string {
  const level = Number(node.tag.slice(1));
  const id = node.attrs.id;
  const anchor = id ? '<a id="' + id.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;") + '"></a>\n\n' : "";
  return anchor + "#".repeat(level) + " " + childrenMarkdown(node.children).trim();
}

function renderNode(node: HtmlNode): string {
  if (node.kind === "text") return decodeEntities(node.value).replace(/\s+/g, " ");
  if (isSkipped(node)) return "";

  if (/^h[1-6]$/.test(node.tag)) return renderHeading(node);
  if (node.tag === "header") return renderHeader(node);
  if (node.tag === "pre") return fencedCode(plainText(node));
  if (node.tag === "code") return inlineCode(plainText(node).trim());
  if (node.tag === "ul" || node.tag === "ol") return renderList(node);
  if (node.tag === "table") return renderTable(node);
  if (node.tag === "br") return "\n";
  if (node.tag === "hr") return "---";

  if (node.tag === "a") {
    const text = childrenMarkdown(node.children).trim();
    const href = node.attrs.href;
    if (!text) return "";
    return href ? "[" + escapeLinkText(text) + "](" + escapeLinkTarget(markdownDocHref(href)) + ")" : text;
  }
  if (node.tag === "strong" || node.tag === "b") return "**" + childrenMarkdown(node.children).trim() + "**";
  if (node.tag === "em" || node.tag === "i") return "*" + childrenMarkdown(node.children).trim() + "*";
  if (node.tag === "del" || node.tag === "s") return "~~" + childrenMarkdown(node.children).trim() + "~~";
  if (node.tag === "img") return node.attrs.alt ? "![" + escapeLinkText(node.attrs.alt) + "](" + escapeLinkTarget(node.attrs.src ?? "") + ")" : "";

  if (node.attrs.role === "note") {
    const label = node.attrs["aria-label"] ?? "Note";
    const text = childrenMarkdown(node.children).trim();
    const quoted = text.split("\n").map((line) => (line ? "> " + line : ">"));
    return "> **" + label + "**\n>\n" + quoted.join("\n");
  }

  if (node.tag === "details") {
    const summary = node.children.find((child): child is HtmlElement => isElement(child) && child.tag === "summary");
    const rest = node.children.filter((child) => child !== summary);
    const title = summary ? "**" + childrenMarkdown(summary.children).trim() + "**" : "";
    const body = childrenMarkdown(rest).trim();
    return [title, body].filter(Boolean).join("\n\n");
  }
  if (node.tag === "summary") return "**" + childrenMarkdown(node.children).trim() + "**";
  if (node.tag === "blockquote") {
    return childrenMarkdown(node.children).trim().split("\n").map((line) => (line ? "> " + line : "> ")).join("\n");
  }

  return childrenMarkdown(node.children);
}

function normalizeMarkdown(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const result: string[] = [];
  let fence: { char: string; length: number } | null = null;
  let blankLineAdded = false;

  for (const original of lines) {
    const line: string = fence ? original : original.trimEnd();
    const fenceMatch: RegExpMatchArray | null = line.match(/^\s*(`{3,}|~{3,})/);
    if (!fence && fenceMatch) {
      fence = { char: fenceMatch[1][0], length: fenceMatch[1].length };
    } else if (fence && line.trimStart().startsWith(fence.char.repeat(fence.length))) {
      fence = null;
    }

    if (!fence && line.trim() === "") {
      if (!blankLineAdded) result.push("");
      blankLineAdded = true;
    } else {
      result.push(line);
      blankLineAdded = false;
    }
  }

  return result.join("\n").trim();
}

/** The Markdown endpoint for a docs page. */
export function docsMarkdownPath(slug: string): string {
  return "/api/docs/" + encodeURIComponent(slug) + "/md";
}

/** Render the current in-app React docs for a slug as Markdown, or null for an unknown/incomplete slug. */
// The React renderer and docs content are loaded only when a page is requested. Static imports here
// would put react-dom/server into every route that shares this module (deploy pipeline, adoption).
export async function buildDocsMarkdown(slug: string): Promise<string | null> {
  const section = getSection(slug);
  if (!section) return null;
  const [{ renderToStaticMarkup }, { CONTENT }] = await Promise.all([
    import("react-dom/server"),
    import("@/app/(docs)/docs/_content"),
  ]);
  const content = CONTENT[slug];
  const summary = SUMMARIES[slug];
  if (!content || !summary) return null;

  const html = renderToStaticMarkup(content());
  const body = normalizeMarkdown(renderNode(parseHtml(html)));
  return ["---", "title: " + JSON.stringify(section.title), "description: " + JSON.stringify(summary), "---", "", body]
    .join("\n")
    .trimEnd() + "\n";
}

/** Build the agent entry point from the same navigation and summary data as the in-app docs. */
export function buildLlmsTxt(): string {
  const lines = [
    "# Egg",
    "> Agent entry points for Egg's in-app documentation, public API, and MCP tools.",
    "",
    "## Documentation",
    "",
  ];

  for (const group of DOCS_NAV) {
    lines.push("### " + group.group, "");
    for (const section of group.sections) {
      const summary = SUMMARIES[section.id];
      if (!summary) throw new Error("Missing summary for docs page: " + section.id);
      lines.push("- [" + section.title + "](" + docsMarkdownPath(section.id) + "): " + summary);
    }
    lines.push("");
  }

  lines.push(
    "## API",
    "",
    "- [OpenAPI document](/api/v1/openapi.json): Generated OpenAPI description of Egg's public API; calls use scoped Egg bearer tokens.",
    "",
    "## MCP",
    "",
    "- [MCP endpoint](/api/mcp): HTTP JSON-RPC endpoint for Egg's API-backed tools. Send a `tools/list` request to discover the live registry; tool calls share the API's scopes and owner checks.",
    ""
  );

  return lines.join("\n");
}
