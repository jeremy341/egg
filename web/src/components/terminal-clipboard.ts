export async function copyToClipboard(
  text: string,
  clipboard: Pick<Clipboard, "writeText"> | undefined,
  reportFailure: () => void,
): Promise<void> {
  if (!clipboard) {
    reportFailure();
    return;
  }
  try {
    await clipboard.writeText(text);
  } catch {
    reportFailure();
  }
}

export async function pasteFromClipboard(
  clipboard: Pick<Clipboard, "readText"> | undefined,
  paste: (text: string) => void,
  reportFailure: () => void,
): Promise<void> {
  if (!clipboard) {
    reportFailure();
    return;
  }
  try {
    const text = await clipboard.readText();
    if (text) paste(text);
  } catch {
    reportFailure();
  }
}
