import { createHash } from 'crypto';

/**
 * Stable JSON serialization with object keys sorted recursively.
 *
 * PostgreSQL normalizes the key order of JSON documents on storage/read, so a
 * hash computed over the original in-memory object (e.g. at submission time)
 * will not match a hash recomputed from the value read back from the database
 * unless both sides canonicalize key order. All snapshot integrity checks must
 * use this canonical form.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}

export function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

export function computeSnapshotHash(snapshot: unknown): string {
  return sha256(canonicalJson(snapshot));
}
