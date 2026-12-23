/**
 * Which of the three setup steps a server is on, and what to do when the connection test fails.
 * Pure code for the connect page (components/connect-flow.tsx).
 */

/** The three steps, in order. The connect page numbers them from this list. */
export const CONNECT_STEPS = [
  "Enter your Nest username",
  "Add the key in the Nest dashboard",
  "Test the connection",
] as const;

export type StepState = "done" | "current" | "todo";

/** What the server stores while the first connection waits for the owner to check the fingerprint. */
export const needsHostKeyConfirm = (message: string | null | undefined) => message === "Confirm host key";

export type FailureKind = "auth" | "timeout" | "network" | "host-key" | "other";

/**
 * Read from the message, because after a reload the page only has the saved text. The patterns
 * match the messages in server/ssh/connection.ts.
 */
export function failureKind(message: string): FailureKind {
  const text = message.toLowerCase();
  if (text.includes("rejected the key")) return "auth";
  if (text.startsWith("the host key of")) return "host-key";
  if (text.includes("timed out")) return "timeout";
  if (text.includes("could not reach")) return "network";
  return "other";
}

/** What to do next, in order. The page shows these under the error itself. */
export function failureSteps(kind: FailureKind): string[] {
  switch (kind) {
    case "auth":
      return [
        "Copy the public key again with the Copy button, so none of it is missed.",
        "Paste it on the SSH Keys page of the Nest dashboard and save it.",
        "Check that the username is exactly your Nest username. If it is not, press Disconnect and start again.",
        "Press Test connection again.",
      ];
    case "timeout":
      return [
        "Your container may be stopped or still starting. Check it in the Nest dashboard.",
        "Wait a minute, then press Test connection again.",
      ];
    case "network":
      return [
        "Wait a minute, then press Test connection again.",
        "If it keeps failing, Nest itself may be down.",
      ];
    case "host-key":
      return [
        "Nothing was sent to the server.",
        "A changed host key can mean someone is intercepting the connection. Do not go on unless you know why it changed.",
        "If you do know why, press Disconnect, add the server again and check the new fingerprint.",
      ];
    case "other":
      return [
        "Press Test connection again.",
        "If it keeps failing, read the connecting guide.",
      ];
  }
}

/**
 * The state of the three steps for a server that is not connected yet. Egg cannot see whether the
 * key was pasted, so step 2 is only ticked once the server has let the key in.
 */
export function connectSteps(input: {
  /** The message of the failed test, or null. */
  failure: string | null;
  /** The fingerprint is waiting to be checked, which only happens after the key was accepted. */
  hostKeyPending: boolean;
  /** The person opened the Nest dashboard from this page since the last test. */
  openedDashboard: boolean;
  /** This key has connected before. */
  connectedBefore: boolean;
}): [StepState, StepState, StepState] {
  const { failure, hostKeyPending, openedDashboard, connectedBefore } = input;
  if (hostKeyPending) return ["done", "done", "current"];
  const rejected = failure !== null && failureKind(failure) === "auth";
  const onTest = openedDashboard || (!rejected && (failure !== null || connectedBefore));
  if (!onTest) return ["done", "current", "todo"];
  return ["done", connectedBefore && !rejected ? "done" : "todo", "current"];
}
