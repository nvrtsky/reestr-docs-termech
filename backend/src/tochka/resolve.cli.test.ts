import assert from 'node:assert/strict';
import test from 'node:test';

import { parseResolveArguments } from './resolve.cli.js';

test('parses a workflow confirmation', () => {
  assert.deepEqual(
    parseResolveArguments([
      '--customer-code',
      '300000000',
      '--payment-id',
      'pay-1',
      '--confirm-workflow-id',
      'workflow-1',
    ]),
    {
      customerCode: '300000000',
      paymentId: 'pay-1',
      confirmWorkflowId: 'workflow-1',
      retryWorkflow: false,
      acknowledgeDuplicateRisk: false,
    },
  );
});

test('requires explicit acknowledgement before a workflow retry', () => {
  assert.throws(
    () => parseResolveArguments([
      '--customer-code',
      '300000000',
      '--payment-id',
      'pay-1',
      '--retry-workflow',
    ]),
    /acknowledge-duplicate-risk/,
  );
});

test('rejects two resolution modes', () => {
  assert.throws(
    () => parseResolveArguments([
      '--customer-code',
      '300000000',
      '--payment-id',
      'pay-1',
      '--confirm-workflow-id',
      'workflow-1',
      '--retry-workflow',
      '--acknowledge-duplicate-risk',
    ]),
    /either/,
  );
});

test('does not consume another flag as an identifier value', () => {
  assert.throws(
    () => parseResolveArguments([
      '--customer-code',
      '--payment-id',
      'pay-1',
      '--retry-workflow',
      '--acknowledge-duplicate-risk',
    ]),
    /customer-code and --payment-id are required/,
  );
});
