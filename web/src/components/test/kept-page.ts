/**
 * Render a component the way a kept page holds it: inside <Activity>, which hides it on navigation
 * instead of unmounting it (cacheComponents). The test setup has no DOM, so this is just enough of
 * one for react-dom to draw into. Handlers are called straight from the element's React props.
 */
import { Activity, act, createElement, type ActivityProps, type ReactElement } from "react";

type Props = Record<string, unknown>;

export class FakeNode {
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  ownerDocument!: FakeDocument;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  attributes = new Map<string, string>();
  style: Record<string, unknown> = {
    setProperty(this: Record<string, unknown>, name: string, value: string) { this[name] = value; },
    removeProperty(this: Record<string, unknown>, name: string) { delete this[name]; },
  };
  value = "";
  checked = false;
  nodeValue: string | null = null;

  constructor(public nodeType: number, public nodeName: string) {}

  get tagName() { return this.nodeName; }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild(): FakeNode | null { return this.childNodes.at(-1) ?? null; }
  get nextSibling(): FakeNode | null {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  get options() { return this.childNodes.filter((n) => n.nodeName === "OPTION"); }
  get textContent(): string {
    return this.nodeType === 3 ? (this.nodeValue ?? "") : this.childNodes.map((n) => n.textContent).join("");
  }
  set textContent(text: string) {
    if (this.nodeType === 3) { this.nodeValue = text; return; }
    this.childNodes = [];
    if (text) this.appendChild(this.ownerDocument.createTextNode(text));
  }

  appendChild(child: FakeNode) { return this.insertBefore(child, null); }
  insertBefore(child: FakeNode, before: FakeNode | null) {
    child.parentNode?.removeChild(child);
    const at = before ? this.childNodes.indexOf(before) : this.childNodes.length;
    this.childNodes.splice(at, 0, child);
    child.parentNode = this;
    return child;
  }
  removeChild(child: FakeNode) {
    this.childNodes = this.childNodes.filter((n) => n !== child);
    child.parentNode = null;
    return child;
  }
  setAttribute(name: string, value: string) { this.attributes.set(name, String(value)); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  hasAttribute(name: string) { return this.attributes.has(name); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  addEventListener() {}
  removeEventListener() {}
  focus() {}
  /** Selectors are not understood: nothing on this page matches one. */
  querySelector() { return null; }
  querySelectorAll(): FakeNode[] { return []; }
  contains(other: FakeNode | null): boolean { return other !== null && (other === this || this.contains(other.parentNode)); }
}

class FakeDocument extends FakeNode {
  documentElement: FakeNode;
  body: FakeNode;
  activeElement: FakeNode | null = null;
  defaultView: unknown = globalThis;

  constructor() {
    super(9, "#document");
    this.ownerDocument = this;
    this.documentElement = this.createElement("html");
    this.body = this.createElement("body");
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
  }
  private own(node: FakeNode) { node.ownerDocument = this; return node; }
  createElement(tag: string) { return this.own(new FakeNode(1, tag.toUpperCase())); }
  createElementNS(namespace: string, tag: string) {
    const node = this.createElement(tag);
    node.namespaceURI = namespace;
    return node;
  }
  createTextNode(text: string) {
    const node = this.own(new FakeNode(3, "#text"));
    node.nodeValue = text;
    return node;
  }
  createComment(text: string) {
    const node = this.own(new FakeNode(8, "#comment"));
    node.nodeValue = text;
    return node;
  }
  getElementById(id: string) { return all(this).find((n) => n.attributes.get("id") === id) ?? null; }
}

function all(node: FakeNode): FakeNode[] {
  return node.childNodes.flatMap((n) => [n, ...all(n)]);
}

const propsOf = (node: FakeNode): Props => {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return key ? (node as unknown as Record<string, Props>)[key] : {};
};

export async function keptPage(element: ReactElement) {
  const document = new FakeDocument();
  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    document,
    window: globalThis,
    location: { hash: "", pathname: "/", search: "", href: "http://localhost/" },
    HTMLIFrameElement: class {},
    MutationObserver: class { observe() {} disconnect() {} },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  // Loaded after the globals: react-dom looks for a DOM once, when it is first imported.
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  let current = element;
  let mode: "visible" | "hidden" = "visible";
  const draw = () => act(async () => root.render(createElement(Activity, { mode } as ActivityProps, current)));
  await draw();

  const elements = () => all(document.body).filter((n) => n.nodeType === 1);
  const find = (match: (node: FakeNode, props: Props) => boolean, what: string) => {
    const found = elements().find((n) => match(n, propsOf(n)));
    if (!found) throw new Error(`Nothing on the page matches ${what}: ${document.body.textContent}`);
    return found;
  };
  const byText = (tag: string, text: string) =>
    find((n) => n.nodeName === tag.toUpperCase() && n.textContent.trim() === text, `<${tag}> ${text}`);
  const byId = (id: string) => find((n) => n.attributes.get("id") === id, `#${id}`);
  const call = async (node: FakeNode, handler: string, event: object) => {
    const fn = propsOf(node)[handler] as ((e: object) => unknown) | undefined;
    if (!fn) throw new Error(`<${node.nodeName}> has no ${handler}`);
    // Not awaited: a submit or confirm handler only resolves when its request does.
    await act(async () => { void fn({ preventDefault() {}, stopPropagation() {}, currentTarget: node, ...event }); });
  };

  return {
    text: () => container.textContent,
    elements,
    props: propsOf,
    byId,
    byText,
    find,
    maybe: (tag: string, text: string) =>
      elements().find((n) => n.nodeName === tag.toUpperCase() && n.textContent.trim() === text) ?? null,
    click: (node: FakeNode) => call(node, "onClick", {}),
    submit: (node: FakeNode) => call(node, "onSubmit", {}),
    type: (node: FakeNode, value: string) => call(node, "onChange", { target: { value, checked: false } }),
    tick: (node: FakeNode, checked: boolean) => call(node, "onChange", { target: { value: "on", checked } }),
    /** Navigate away: the page is hidden and kept. */
    hide: () => { mode = "hidden"; return draw(); },
    /** Come back to the kept page. */
    show: () => { mode = "visible"; return draw(); },
    /** The server sends newer props. */
    rerender: (next: ReactElement) => { current = next; return draw(); },
    /** Let answered requests and their state updates settle. */
    settle: () => act(async () => { await new Promise((resolve) => setImmediate(resolve)); }),
    unmount: () => act(async () => root.unmount()),
  };
}
