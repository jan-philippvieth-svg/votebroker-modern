import { createHash, timingSafeEqual } from "node:crypto";

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/**
 * True when `provided` (an x-operator-token header value) equals the configured
 * operator token. An unset token never matches. Both sides are hashed first so
 * the constant-time comparison neither throws on nor leaks a length difference.
 */
export function operatorTokenMatches(provided: string | string[] | undefined, expected: string): boolean {
  const token = Array.isArray(provided) ? provided[0] : provided;
  if (!token || !expected) return false;
  return timingSafeEqual(digest(token), digest(expected));
}
