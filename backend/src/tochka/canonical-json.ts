import { createHash } from 'node:crypto';

export type JsonPrimitive = boolean | null | number | string;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export function canonicalizeJson(value: unknown): string {
  return JSON.stringify(toCanonicalJsonValue(value, new Set<object>()));
}

export function canonicalJsonSha256(value: unknown): string {
  return sha256Hex(canonicalizeJson(value));
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function toCanonicalJsonValue(value: unknown, ancestors: Set<object>): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('Canonical JSON does not support non-finite numbers.');
    }

    return value;
  }

  if (typeof value !== 'object') {
    throw new TypeError(`Canonical JSON does not support values of type ${typeof value}.`);
  }

  if (ancestors.has(value)) {
    throw new TypeError('Canonical JSON does not support cyclic values.');
  }

  ancestors.add(value);

  try {
    if (Array.isArray(value)) {
      return value.map((entry) => toCanonicalJsonValue(entry, ancestors));
    }

    const prototype = Object.getPrototypeOf(value) as object | null;
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('Canonical JSON accepts only plain objects and arrays.');
    }

    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [
          key,
          toCanonicalJsonValue((value as Record<string, unknown>)[key], ancestors),
        ]),
    );
  } finally {
    ancestors.delete(value);
  }
}
