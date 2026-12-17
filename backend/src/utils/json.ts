/** Fit an oversized string to its JSON character budget, including quotes and escapes. */
export function jsonStringPrefix(text: string, budget: number): string {
  let low = 0;
  let high = Math.min(text.length, budget - 2);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (JSON.stringify(text.slice(0, mid)).length <= budget) low = mid;
    else high = mid - 1;
  }
  if (low > 0 && /[\uD800-\uDBFF]/.test(text[low - 1])) low--;
  return text.slice(0, low);
}

/** Parse stored JSON text; empty, non-string or malformed input returns `fallback` (one bad row must not fail a list). */
export function parseJsonOr<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || value.length === 0) {
    return fallback;
  }

  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function isPlainRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Read a JSON object that may arrive already parsed or as text; anything that is not an object becomes `{}` (a shallow copy). */
export function parseJsonRecord(value: unknown): Record<string, any> {
  if (isPlainRecord(value)) {
    return { ...value };
  }

  const parsed = typeof value === 'string' && value.trim() ? parseJsonOr<unknown>(value, null) : null;
  return isPlainRecord(parsed) ? { ...parsed } : {};
}
