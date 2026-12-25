/**
 * Saving an empty value under a name and target that already exist would erase the stored value, which is
 * never shown and so cannot be put back. Names are trimmed, as the server trims them.
 */
export function wouldBlankStoredValue(
  stored: { key: string; target: string }[],
  key: string,
  target: string,
  value: string
): boolean {
  return value === "" && stored.some((v) => v.key === key.trim() && v.target === target);
}
