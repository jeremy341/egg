/** For loads that replace one another: only the newest one may deliver its reply or failure. */
export function latestOnly() {
  let newest = 0;
  return async function run<T>(work: Promise<T>, onValue: (value: T) => void, onError: (error: unknown) => void) {
    const mine = ++newest;
    try {
      const value = await work;
      if (mine === newest) onValue(value);
    } catch (error) {
      if (mine === newest) onError(error);
    }
  };
}
