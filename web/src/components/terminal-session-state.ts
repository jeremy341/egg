export type TerminalSessionCheckFailure =
  | { kind: "off" }
  | { kind: "error"; message: string };

/** The API reports disabled terminal access with a plain error message. */
export const isTerminalOffMessage = (message: string) => /turned off/i.test(message);

export function terminalSessionCheckFailure(
  error: unknown,
): TerminalSessionCheckFailure {
  const message = error instanceof Error ? error.message : "Could not check for an open terminal.";
  return isTerminalOffMessage(message) ? { kind: "off" } : { kind: "error", message };
}
