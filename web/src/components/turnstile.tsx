"use client";

import { useEffect, useRef, useState } from "react";
import { useTheme } from "next-themes";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

const SCRIPT_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

interface TurnstileApi {
  render(container: HTMLElement, options: Record<string, unknown>): string;
  reset(widgetId: string): void;
  remove(widgetId: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let loading: Promise<TurnstileApi> | null = null;

/** One script for the page. A failed load is forgotten, so "Try again" fetches it afresh. */
function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  loading ??= new Promise<TurnstileApi>((resolve, reject) => {
    const script = document.createElement("script");
    const fail = () => {
      loading = null;
      script.remove();
      reject(new Error("Turnstile did not load"));
    };
    script.src = SCRIPT_URL;
    script.async = true;
    script.onload = () => (window.turnstile ? resolve(window.turnstile) : fail());
    script.onerror = fail;
    document.head.append(script);
  });
  return loading;
}

type Problem = "load" | "failed" | "expired";

const MESSAGES: Record<Problem, string> = {
  load: "The bot check could not load. Check your connection or content blocker, then try again.",
  failed: "The bot check could not run. Try again, or reload the page.",
  expired: "The bot check expired. Complete it again to continue.",
};

/**
 * Cloudflare Turnstile. Inside a form the widget adds its own hidden `cf-turnstile-response` input, so a plain form
 * posts the token by itself. A token works once: change `attempt` after each use to get a new one.
 */
export function Turnstile({
  siteKey,
  onToken,
  attempt = 0,
}: {
  siteKey: string;
  /** The current token, or null while there is none. Must be stable, such as a state setter. */
  onToken: (token: string | null) => void;
  attempt?: number;
}) {
  const box = useRef<HTMLDivElement>(null);
  const widget = useRef<string | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [retry, setRetry] = useState(0);
  const { resolvedTheme } = useTheme();

  useEffect(() => {
    let cancelled = false;
    const drop = (reason: Problem) => {
      onToken(null);
      setProblem(reason);
    };
    loadTurnstile().then(
      (turnstile) => {
        const container = box.current;
        if (cancelled || !container) return;
        setProblem(null);
        widget.current = turnstile.render(container, {
          sitekey: siteKey,
          theme: resolvedTheme === "light" || resolvedTheme === "dark" ? resolvedTheme : "auto",
          // The full-width widget needs 300px, more than the card has on the narrowest phones.
          size: container.clientWidth < 300 ? "compact" : "flexible",
          callback: (token: string) => {
            setProblem(null);
            onToken(token);
          },
          "expired-callback": () => drop("expired"),
          "timeout-callback": () => drop("expired"),
          "error-callback": () => {
            drop("failed");
            return true;
          },
        });
      },
      () => {
        if (!cancelled) drop("load");
      }
    );
    return () => {
      cancelled = true;
      if (widget.current !== null) window.turnstile?.remove(widget.current);
      widget.current = null;
      onToken(null);
    };
  }, [siteKey, onToken, resolvedTheme, retry]);

  useEffect(() => {
    const reset = () => {
      if (widget.current === null) return;
      onToken(null);
      window.turnstile?.reset(widget.current);
    };
    if (attempt > 0) reset();
    // Coming back with the browser's Back button can restore the page with an already used token.
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) reset();
    };
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, [attempt, onToken]);

  return (
    <div className="space-y-2">
      {/* Holds the widget's height so the button does not jump, but leaves no gap above a message. */}
      <div ref={box} className={problem ? "flex w-full justify-center" : "flex min-h-[65px] w-full justify-center"} />
      {problem ? (
        <Alert tone="error" role="alert">
          <p>{MESSAGES[problem]}</p>
          <Button type="button" variant="outline" className="mt-2" onClick={() => setRetry((n) => n + 1)}>
            Try again
          </Button>
        </Alert>
      ) : null}
    </div>
  );
}

/** The widget and the submit button of a plain HTML form, which waits for a token so typed fields are not lost. */
export function TurnstileSubmit({ siteKey, children }: { siteKey: string; children: React.ReactNode }) {
  const [token, setToken] = useState<string | null>(null);
  return (
    <div className="space-y-3">
      <Turnstile siteKey={siteKey} onToken={setToken} />
      <Button type="submit" size="lg" className="w-full" disabled={!token}>
        {children}
      </Button>
    </div>
  );
}
