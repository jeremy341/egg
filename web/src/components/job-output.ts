/**
 * An output read may answer after its panel was closed or another job's was opened.
 * Only the panel still waiting for that job takes it.
 */
export function settleOutput<T extends { id: string }>(open: T | null, answer: T): T | null {
  return open?.id === answer.id ? answer : open;
}
