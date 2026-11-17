import assert from 'node:assert/strict';
import test from 'node:test';

import { TochkaRawDataRetention } from './retention.js';

const NOW = new Date('2026-08-26T09:00:00.000Z');

test('raw retention uses the exact 90 day cutoff without Bitrix readiness', async () => {
  const cutoffs: Date[] = [];
  const retention = new TochkaRawDataRetention(
    {
      async purgeRawData(cutoff) {
        cutoffs.push(cutoff);
        return [{ id: 'purged-record' }];
      },
    },
    {
      now: () => NOW,
      runImmediately: false,
      retentionLogger: { info() {}, warn() {} },
    },
  );

  await retention.runOnce();

  assert.deepEqual(cutoffs.map((cutoff) => cutoff.toISOString()), [
    '2026-05-28T09:00:00.000Z',
  ]);
});
