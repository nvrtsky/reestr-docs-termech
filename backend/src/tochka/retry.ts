const RETRY_DELAYS_MS = [
  60_000,
  5 * 60_000,
  15 * 60_000,
  60 * 60_000,
  6 * 60 * 60_000,
  24 * 60 * 60_000,
] as const;

export function retryDelayMs(failureNumber: number) {
  const index = Math.min(
    Math.max(Math.trunc(failureNumber) - 1, 0),
    RETRY_DELAYS_MS.length - 1,
  );
  return RETRY_DELAYS_MS[index];
}

export function nextRetryAt(now: Date, failureNumber: number) {
  return new Date(now.getTime() + retryDelayMs(failureNumber));
}
