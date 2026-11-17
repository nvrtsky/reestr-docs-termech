import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalizeJson, canonicalJsonSha256, sha256Hex } from './canonical-json.js';

test('canonicalizes object keys recursively while preserving array order', () => {
  const first = {
    z: 1,
    nested: { second: true, first: 'value' },
    array: [{ b: 2, a: 1 }, 'tail'],
  };
  const reordered = {
    array: [{ a: 1, b: 2 }, 'tail'],
    nested: { first: 'value', second: true },
    z: 1,
  };

  assert.equal(
    canonicalizeJson(first),
    '{"array":[{"a":1,"b":2},"tail"],"nested":{"first":"value","second":true},"z":1}',
  );
  assert.equal(canonicalJsonSha256(first), canonicalJsonSha256(reordered));
  assert.notEqual(canonicalJsonSha256([1, 2]), canonicalJsonSha256([2, 1]));
});

test('hashes raw JWT strings without normalization', () => {
  assert.equal(
    sha256Hex('header.payload.signature'),
    '256d04db4e5e4ac308751ed0885b722b758630567c53a7125ed9fbd068e5c3f6',
  );
});

test('rejects values which cannot occur in decoded JSON', () => {
  assert.throws(() => canonicalizeJson(undefined), /does not support values/);
  assert.throws(() => canonicalizeJson(Number.NaN), /non-finite/);
  assert.throws(() => canonicalizeJson(new Date()), /plain objects/);

  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalizeJson(cyclic), /cyclic/);
});
