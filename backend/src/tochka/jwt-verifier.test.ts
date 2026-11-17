import assert from 'node:assert/strict';
import test from 'node:test';
import {
  exportJWK,
  generateKeyPair,
  SignJWT,
  type JWK,
  type JSONWebKeySet,
} from 'jose';
import { TochkaJwtVerificationError, TochkaJwtVerifier } from './jwt-verifier.js';

interface SigningKey {
  jwks: JSONWebKeySet;
  kid: string;
  privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
  publicJwk: JWK;
}

test('verifies RS256 tokens and caches the key set', async () => {
  const key = await createSigningKey('current');
  const token = await sign(key, { paymentId: 'payment-1' }, false);
  const publicJwkWithoutKid = { ...key.publicJwk };
  delete publicJwkWithoutKid.kid;
  const fetchSequence = createJwksFetch([publicJwkWithoutKid]);
  const verifier = new TochkaJwtVerifier({ fetch: fetchSequence.fetch });

  const first = await verifier.verify(token);
  const second = await verifier.verify(token);

  assert.equal(first.payload.paymentId, 'payment-1');
  assert.equal(second.protectedHeader.alg, 'RS256');
  assert.equal(fetchSequence.calls(), 1);
});

test('refreshes the JWK set once when a matching kid has a new key', async () => {
  const oldKey = await createSigningKey('rotating-key');
  const newKey = await createSigningKey('rotating-key');
  const token = await sign(newKey, { paymentId: 'after-rotation' });
  const fetchSequence = createJwksFetch([oldKey.jwks, newKey.jwks]);
  const verifier = new TochkaJwtVerifier({ fetch: fetchSequence.fetch });

  const verified = await verifier.verify(token);

  assert.equal(verified.payload.paymentId, 'after-rotation');
  assert.equal(fetchSequence.calls(), 2);
});

test('refreshes expired cache entries after 24 hours', async () => {
  const key = await createSigningKey('cache-key');
  const token = await sign(key, { paymentId: 'cached' });
  const fetchSequence = createJwksFetch([key.jwks, key.jwks]);
  let now = 1_000;
  const verifier = new TochkaJwtVerifier({
    cacheTtlMs: 24 * 60 * 60 * 1_000,
    fetch: fetchSequence.fetch,
    now: () => now,
  });

  await verifier.verify(token);
  now += 24 * 60 * 60 * 1_000 + 1;
  await verifier.verify(token);

  assert.equal(fetchSequence.calls(), 2);
});

test('rejects unsupported algorithms before making a JWK request', async () => {
  const token = await new SignJWT({ paymentId: 'not-rsa' })
    .setProtectedHeader({ alg: 'HS256' })
    .sign(new TextEncoder().encode('a-secret-that-is-long-enough'));
  const fetchSequence = createJwksFetch([]);
  const verifier = new TochkaJwtVerifier({ fetch: fetchSequence.fetch });

  await assert.rejects(
    verifier.verify(token),
    (error: unknown) => isVerificationError(error, 'unsupported_algorithm'),
  );
  assert.equal(fetchSequence.calls(), 0);
});

test('classifies unavailable keys separately from an invalid signature', async () => {
  const signingKey = await createSigningKey('signing-key');
  const unrelatedKey = await createSigningKey('unrelated-key');
  const token = await sign(signingKey, { paymentId: 'invalid-signature' });
  const invalidSignatureFetch = createJwksFetch([unrelatedKey.jwks, unrelatedKey.jwks]);

  await assert.rejects(
    new TochkaJwtVerifier({ fetch: invalidSignatureFetch.fetch }).verify(token),
    (error: unknown) => isVerificationError(error, 'invalid_signature'),
  );
  assert.equal(invalidSignatureFetch.calls(), 2);

  const unavailableFetch = (async () => new Response('', { status: 503 })) as typeof globalThis.fetch;
  await assert.rejects(
    new TochkaJwtVerifier({ fetch: unavailableFetch }).verify(token),
    (error: unknown) => isVerificationError(error, 'key_unavailable'),
  );
});

test('rate-limits forced JWK refreshes for sequential invalid signatures', async () => {
  const signingKey = await createSigningKey('untrusted-key');
  const trustedKey = await createSigningKey('trusted-key');
  const token = await sign(signingKey, { paymentId: 'invalid-signature' });
  const fetchSequence = createJwksFetch([trustedKey.jwks, trustedKey.jwks]);
  const verifier = new TochkaJwtVerifier({
    fetch: fetchSequence.fetch,
    refreshCooldownMs: 60_000,
  });

  await assert.rejects(
    verifier.verify(token),
    (error: unknown) => isVerificationError(error, 'invalid_signature'),
  );
  await assert.rejects(
    verifier.verify(token),
    (error: unknown) => isVerificationError(error, 'invalid_signature'),
  );

  assert.equal(fetchSequence.calls(), 2);
});

async function createSigningKey(kid: string): Promise<SigningKey> {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const publicJwk = await exportJWK(publicKey);
  publicJwk.alg = 'RS256';
  publicJwk.kid = kid;
  publicJwk.use = 'sig';

  return {
    jwks: { keys: [publicJwk] },
    kid,
    privateKey,
    publicJwk,
  };
}

async function sign(
  key: SigningKey,
  payload: Record<string, unknown>,
  includeKid = true,
): Promise<string> {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'RS256', ...(includeKid ? { kid: key.kid } : {}), typ: 'JWT' })
    .sign(key.privateKey);
}

function createJwksFetch(sequence: Array<JWK | JSONWebKeySet>): {
  calls: () => number;
  fetch: typeof globalThis.fetch;
} {
  let callCount = 0;

  const fetch = (async () => {
    const value = sequence[Math.min(callCount, sequence.length - 1)];
    callCount += 1;
    if (value === undefined) {
      return new Response('', { status: 503 });
    }

    return Response.json(value);
  }) as typeof globalThis.fetch;

  return { calls: () => callCount, fetch };
}

function isVerificationError(error: unknown, code: TochkaJwtVerificationError['code']): boolean {
  assert.ok(error instanceof TochkaJwtVerificationError);
  assert.equal(error.code, code);
  return true;
}
