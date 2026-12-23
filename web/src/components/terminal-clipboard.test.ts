import { describe, expect, it, vi } from "vitest";
import { copyToClipboard, pasteFromClipboard } from "./terminal-clipboard";

describe("terminal clipboard actions", () => {
  it("reports a failed copy", async () => {
    const reportFailure = vi.fn();
    const clipboard = { writeText: vi.fn().mockRejectedValue(new Error("denied")) };

    await copyToClipboard("selected text", clipboard, reportFailure);

    expect(reportFailure).toHaveBeenCalledOnce();
  });

  it("reports a failed paste without sending text", async () => {
    const reportFailure = vi.fn();
    const paste = vi.fn();
    const clipboard = { readText: vi.fn().mockRejectedValue(new Error("denied")) };

    await pasteFromClipboard(clipboard, paste, reportFailure);

    expect(paste).not.toHaveBeenCalled();
    expect(reportFailure).toHaveBeenCalledOnce();
  });
});
