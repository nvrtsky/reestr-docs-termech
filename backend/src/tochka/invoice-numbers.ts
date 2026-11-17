const ACCOUNT_MARKER = /(?<![\p{L}\p{N}_])(?:сч[её]т(?:а|у|ам)?|сч\.)(?![\p{L}\p{N}_])/giu;
const NEGATED_MARKER_PREFIX = /(?:^|[^\p{L}\p{N}_])без\s*$/iu;
const IDENTIFIER = /^[\p{Script=Cyrillic}\p{Script=Latin}0-9._/-]{1,64}/u;
const IDENTIFIER_CHARACTER = /^[\p{Script=Cyrillic}\p{Script=Latin}0-9._/-]$/u;
const LEADING_DECORATION = /^\s*(?:на\s+оплату\s*)?(?:[:=\-–—]\s*)?(?:№|N|#)?\s*/iu;
const LIST_SEPARATOR = /^\s*[,;]\s*(?:№|N|#)?\s*/iu;

export function extractInvoiceNumbers(purpose: string): string[] {
  const matches: string[] = [];
  const seen = new Set<string>();

  for (const marker of purpose.matchAll(ACCOUNT_MARKER)) {
    const markerIndex = marker.index;
    if (markerIndex === undefined || NEGATED_MARKER_PREFIX.test(purpose.slice(0, markerIndex))) {
      continue;
    }

    const afterMarker = purpose.slice(markerIndex + marker[0].length);
    const decoration = LEADING_DECORATION.exec(afterMarker);
    let cursor = decoration?.[0].length ?? 0;
    const first = readIdentifier(afterMarker, cursor);

    if (first === undefined) {
      continue;
    }

    addUnique(first.value, matches, seen);
    cursor = first.end;

    while (cursor < afterMarker.length) {
      const separator = LIST_SEPARATOR.exec(afterMarker.slice(cursor));
      if (separator === null) {
        break;
      }

      const next = readIdentifier(afterMarker, cursor + separator[0].length);
      if (next === undefined) {
        break;
      }

      addUnique(next.value, matches, seen);
      cursor = next.end;
    }
  }

  return matches;
}

export function extractInvoiceNumbersForBitrix(purpose: string): string | undefined {
  const numbers = extractInvoiceNumbers(purpose);
  return numbers.length === 0 ? undefined : numbers.join(', ');
}

function readIdentifier(source: string, start: number): { end: number; value: string } | undefined {
  const match = IDENTIFIER.exec(source.slice(start));
  if (match === null) {
    return undefined;
  }

  const rawValue = match[0];
  const followingCharacter = source[start + rawValue.length];
  if (followingCharacter !== undefined && IDENTIFIER_CHARACTER.test(followingCharacter)) {
    return undefined;
  }

  const value = rawValue.replace(/[._/-]+$/u, '');
  if (value.length === 0 || !/\d/u.test(value)) {
    return undefined;
  }

  return { end: start + rawValue.length, value };
}

function addUnique(value: string, target: string[], seen: Set<string>): void {
  const identity = value.toLocaleLowerCase('ru-RU');
  if (seen.has(identity)) {
    return;
  }

  seen.add(identity);
  target.push(value);
}
