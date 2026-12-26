import Link from "next/link";
import { ArrowClockwiseIcon } from "@phosphor-icons/react/dist/ssr";
import { Alert } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
import { describeConnectionError } from "@/lib/connection-error";
import { cn } from "@/lib/utils";

/**
 * The one error shown when a container read fails. A connection problem is a
 * single plain sentence with Try again and a link to /connect, and the raw
 * message sits behind a disclosure. Any other message is shown as it is.
 */
export function ConnectionAlert({
  message,
  onRetry,
  retrying = false,
  note,
  className,
}: {
  message: string;
  onRetry: () => void;
  retrying?: boolean;
  /** One extra plain sentence, for example that older results are still on screen. */
  note?: string;
  className?: string;
}) {
  const view = describeConnectionError(message);
  // Some messages name the Connect page without being a lost connection, such as an unconfirmed host key.
  const link = view.connection ? "Check your connection settings" : message.includes("Connect page") ? "Open Connect" : null;
  return (
    <Alert tone="error" role="alert" title={view.summary} className={className}>
      {view.connection ? (
        <p className="text-muted-foreground">
          Your container may be stopped or still starting. Try again in a minute.
        </p>
      ) : null}
      {note ? <p className="text-muted-foreground">{note}</p> : null}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" onClick={onRetry} loading={retrying}>
          <ArrowClockwiseIcon aria-hidden="true" />
          Try again
        </Button>
        {link ? (
          <Link href="/connect" className={cn(buttonVariants({ variant: "outline", size: "sm" }), "px-2.5")}>
            {link}
          </Link>
        ) : null}
      </div>
      {view.connection ? (
        <details className="mt-2 text-label">
          <summary className="touch-target inline-flex min-h-8 cursor-pointer items-center text-muted-foreground underline decoration-[var(--ds-gray-alpha-400)] underline-offset-4 hover:text-foreground max-sm:min-h-10">
            Show details
          </summary>
          <p className="mt-1 font-mono text-[13px] break-words text-muted-foreground">{view.detail}</p>
        </details>
      ) : null}
    </Alert>
  );
}
