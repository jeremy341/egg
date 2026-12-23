import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WHATS_NEW } from "@/lib/whats-new";
import { WhatsNew } from "./whats-new";

vi.mock("@/components/ui/tooltip", () => ({ IconTip: ({ children }: { children: ReactNode }) => children }));

/** A fresh copy of the store, as after a page load, over the given storage. */
async function load(storage: Partial<Storage>) {
  vi.resetModules();
  vi.stubGlobal("window", { localStorage: storage, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  return import("./whats-new-seen");
}

afterEach(() => vi.unstubAllGlobals());

describe("What's new", () => {
  it("lists real calendar dates, newest first, under ids that are not reused", () => {
    const dates = WHATS_NEW.map((entry) => entry.date);
    for (const date of dates) expect(new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10)).toBe(date);
    expect(dates).toEqual([...dates].sort().reverse());
    expect(new Set(WHATS_NEW.map((entry) => entry.id)).size).toBe(WHATS_NEW.length);
  });

  it("remembers what was seen and tells subscribers", async () => {
    const saved = new Map<string, string>();
    const storage = {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => void saved.set(key, value),
    };
    const first = await load(storage);
    const listener = vi.fn();
    first.subscribeSeen(listener);
    expect(first.readSeen()).toBeNull();
    first.markSeen("a");
    expect(listener).toHaveBeenCalledOnce();

    expect((await load(storage)).readSeen()).toBe("a");
  });

  it("still clears the marker when the browser blocks storage", async () => {
    const blocked = () => {
      throw new Error("SecurityError");
    };
    const store = await load({ getItem: blocked, setItem: blocked });
    expect(store.readSeen()).toBeNull();
    expect(() => store.markSeen("a")).not.toThrow();
    expect(store.readSeen()).toBe("a");
  });

  it("renders a named, closed trigger on the server, with no unread marker to mismatch", () => {
    const markup = renderToStaticMarkup(createElement(WhatsNew));
    expect(markup).toContain('aria-label="What&#x27;s new"');
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).not.toContain("data-unseen");
    expect(markup).not.toContain(WHATS_NEW[0].title);
  });
});
