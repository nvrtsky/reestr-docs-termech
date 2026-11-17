import {
  createLocalJWKSet,
  decodeProtectedHeader,
  errors as joseErrors,
  jwtVerify,
  type JSONWebKeySet,
  type JWSHeaderParameters,
  type JWTPayload,
} from 'jose';
import { z } from 'zod';

export const TOCHKA_PUBLIC_JWK_URL = 'https://enter.tochka.com/doc/openapi/static/keys/public';
export const TOCHKA_PUBLIC_JWKS_URL = TOCHKA_PUBLIC_JWK_URL;
export const TOCHKA_JWKS_CACHE_TTL_MS = 24 * 60 * 60 * 1_000;
export const TOCHKA_JWKS_REQUEST_TIMEOUT_MS = 5_000;
export const TOCHKA_JWKS_REFRESH_COOLDOWN_MS = 60_000;

const jsonWebKeySchema = z.object({
  e: z.string().min(1),
  kty: z.literal('RSA'),
  n: z.string().min(1),
}).passthrough();

const jsonWebKeySetSchema = z.object({
  keys: z.array(jsonWebKeySchema).min(1),
});

const tochkaPublicKeysResponseSchema = z.union([jsonWebKeySetSchema, jsonWebKeySchema]);

export type TochkaJwtVerificationErrorCode =
  | 'invalid_claims'
  | 'invalid_signature'
  | 'key_unavailable'
  | 'malformed_token'
  | 'unsupported_algorithm';

export class TochkaJwtVerificationError extends Error {
  readonly code: TochkaJwtVerificationErrorCode;

  constructor(code: TochkaJwtVerificationErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'TochkaJwtVerificationError';
    this.code = code;
  }
}

export interface VerifiedTochkaJwt {
  payload: JWTPayload;
  protectedHeader: JWSHeaderParameters;
}

export interface TochkaJwtVerifierOptions {
  cacheTtlMs?: number;
  fetch?: typeof globalThis.fetch;
  jwksUrl?: string;
  now?: () => number;
  refreshCooldownMs?: number;
  requestTimeoutMs?: number;
}

interface CachedKeySet {
  expiresAt: number;
  value: JSONWebKeySet;
}

export class TochkaJwtVerifier {
  private readonly cacheTtlMs: number;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly jwksUrl: string;
  private readonly now: () => number;
  private readonly requestTimeoutMs: number;
  private readonly refreshCooldownMs: number;
  private cachedKeySet: CachedKeySet | undefined;
  private keySetRequest: Promise<JSONWebKeySet> | undefined;
  private lastForcedRefreshAt: number | undefined;

  constructor(options: TochkaJwtVerifierOptions = {}) {
    this.cacheTtlMs = options.cacheTtlMs ?? TOCHKA_JWKS_CACHE_TTL_MS;
    this.fetchFn = options.fetch ?? globalThis.fetch;
    this.jwksUrl = options.jwksUrl ?? TOCHKA_PUBLIC_JWK_URL;
    this.now = options.now ?? Date.now;
    this.requestTimeoutMs = options.requestTimeoutMs ?? TOCHKA_JWKS_REQUEST_TIMEOUT_MS;
    this.refreshCooldownMs = options.refreshCooldownMs ?? TOCHKA_JWKS_REFRESH_COOLDOWN_MS;

    if (!Number.isFinite(this.cacheTtlMs) || this.cacheTtlMs <= 0) {
      throw new TypeError('cacheTtlMs must be a positive finite number.');
    }
    if (
      !Number.isInteger(this.requestTimeoutMs)
      || this.requestTimeoutMs < 100
      || this.requestTimeoutMs > 30_000
    ) {
      throw new TypeError('requestTimeoutMs must be between 100 and 30000 milliseconds.');
    }
    if (!Number.isInteger(this.refreshCooldownMs) || this.refreshCooldownMs < 1_000) {
      throw new TypeError('refreshCooldownMs must be at least 1000 milliseconds.');
    }

    const parsedUrl = new URL(this.jwksUrl);
    if (parsedUrl.protocol !== 'https:') {
      throw new TypeError('The Tochka JWK URL must use HTTPS.');
    }
  }

  async verify(rawJwt: string): Promise<VerifiedTochkaJwt> {
    const protectedHeader = decodeHeader(rawJwt);
    if (protectedHeader.alg !== 'RS256') {
      throw new TochkaJwtVerificationError(
        'unsupported_algorithm',
        'The Tochka JWT must use RS256.',
      );
    }

    const firstKeySet = await this.getKeySet(false);

    try {
      return await verifyWithKeySet(rawJwt, firstKeySet);
    } catch (error) {
      if (!isRefreshableKeyError(error)) {
        throw classifyVerificationError(error);
      }
    }

    const refreshedKeySet = await this.refreshKeySetAfterFailure();

    try {
      return await verifyWithKeySet(rawJwt, refreshedKeySet);
    } catch (error) {
      throw classifyVerificationError(error);
    }
  }

  clearCache(): void {
    this.cachedKeySet = undefined;
    this.lastForcedRefreshAt = undefined;
  }

  private async refreshKeySetAfterFailure(): Promise<JSONWebKeySet> {
    const now = this.now();
    if (this.keySetRequest !== undefined) {
      return this.keySetRequest;
    }
    if (
      this.lastForcedRefreshAt !== undefined
      && now - this.lastForcedRefreshAt < this.refreshCooldownMs
      && this.cachedKeySet !== undefined
    ) {
      return this.cachedKeySet.value;
    }

    this.lastForcedRefreshAt = now;
    return this.getKeySet(true);
  }

  private async getKeySet(forceRefresh: boolean): Promise<JSONWebKeySet> {
    if (!forceRefresh && this.cachedKeySet !== undefined && this.cachedKeySet.expiresAt > this.now()) {
      return this.cachedKeySet.value;
    }

    if (this.keySetRequest !== undefined) {
      return this.keySetRequest;
    }

    this.keySetRequest = this.fetchKeySet();

    try {
      const value = await this.keySetRequest;
      this.cachedKeySet = {
        expiresAt: this.now() + this.cacheTtlMs,
        value,
      };
      return value;
    } finally {
      this.keySetRequest = undefined;
    }
  }

  private async fetchKeySet(): Promise<JSONWebKeySet> {
    try {
      const response = await this.fetchFn(this.jwksUrl, {
        headers: { accept: 'application/json' },
        method: 'GET',
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });

      if (!response.ok) {
        throw new Error(`JWK endpoint returned HTTP ${response.status}.`);
      }

      const parsed = tochkaPublicKeysResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        throw new Error('JWK endpoint returned an invalid key set.', { cause: parsed.error });
      }

      return 'keys' in parsed.data
        ? parsed.data as JSONWebKeySet
        : { keys: [parsed.data] } as JSONWebKeySet;
    } catch (error) {
      if (error instanceof TochkaJwtVerificationError) {
        throw error;
      }

      throw new TochkaJwtVerificationError(
        'key_unavailable',
        'Unable to load the Tochka public key set.',
        error,
      );
    }
  }
}

function decodeHeader(rawJwt: string): JWSHeaderParameters {
  if (rawJwt.length === 0) {
    throw new TochkaJwtVerificationError('malformed_token', 'The Tochka JWT is empty.');
  }

  try {
    return decodeProtectedHeader(rawJwt);
  } catch (error) {
    throw new TochkaJwtVerificationError(
      'malformed_token',
      'The Tochka JWT has an invalid compact serialization.',
      error,
    );
  }
}

async function verifyWithKeySet(
  rawJwt: string,
  keySet: JSONWebKeySet,
): Promise<VerifiedTochkaJwt> {
  return jwtVerify(rawJwt, createLocalJWKSet(keySet), { algorithms: ['RS256'] });
}

function isRefreshableKeyError(error: unknown): boolean {
  return error instanceof joseErrors.JWSSignatureVerificationFailed
    || error instanceof joseErrors.JWKSNoMatchingKey;
}

function classifyVerificationError(error: unknown): TochkaJwtVerificationError {
  if (error instanceof TochkaJwtVerificationError) {
    return error;
  }

  if (isRefreshableKeyError(error)) {
    return new TochkaJwtVerificationError(
      'invalid_signature',
      'The Tochka JWT signature is invalid.',
      error,
    );
  }

  if (error instanceof joseErrors.JWTClaimValidationFailed
    || error instanceof joseErrors.JWTExpired) {
    return new TochkaJwtVerificationError(
      'invalid_claims',
      'The Tochka JWT claims are invalid.',
      error,
    );
  }

  return new TochkaJwtVerificationError(
    'malformed_token',
    'The Tochka JWT could not be verified.',
    error,
  );
}
