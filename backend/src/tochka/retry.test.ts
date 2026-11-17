import assert from 'node:assert/strict';
import test from 'node:test';

import { nextRetryAt, retryDelayMs } from './retry.js';

test('retry schedule reaches a 24 hour cap', () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 100].map(retryDelayMs),
    [
      60_000,
      300_000,
      900_000,
      3_600_000,
      21_600_000,
      86_400_000,
      86_400_000,
      86_400_000,
    ],
  );
});

test('nextRetryAt does not mutate the provided date', () => {
  const now = new Date('2026-08-26T00:00:00.000Z');
  const next = nextRetryAt(now, 2);

  assert.equal(now.toISOString(), '2026-08-26T00:00:00.000Z');
  assert.equal(next.toISOString(), '2026-08-26T00:05:00.000Z');
});
