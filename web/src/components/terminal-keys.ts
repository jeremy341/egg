/** What the on-screen keys send, for keyboards that lack them. */

export type ArrowKey = "up" | "down" | "right" | "left" | "home" | "end";

const FINAL: Record<ArrowKey, string> = { up: "A", down: "B", right: "C", left: "D", home: "H", end: "F" };

/**
 * A cursor key as xterm would send it. Programs such as vim and htop switch the terminal to "application cursor"
 * mode and then expect ESC O x instead of ESC [ x.
 */
export function cursorKey(key: ArrowKey, application: boolean, ctrl = false): string {
  if (ctrl) return `\x1b[1;5${FINAL[key]}`;
  return `\x1b${application ? "O" : "["}${FINAL[key]}`;
}

/** The control character for Ctrl plus one typed character; anything else is returned as it was. */
export function withCtrl(data: string): string {
  if (data.length !== 1) return data;
  if (data === " ") return "\x00";
  if (data === "?") return "\x7f";
  const code = data.toUpperCase().charCodeAt(0);
  // @ A-Z [ \ ] ^ _
  return code >= 64 && code <= 95 ? String.fromCharCode(code & 31) : data;
}
