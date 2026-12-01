// Slows down guessing: in memory, keyed by client IP and by email address.
// Five failures are free; after that each failure locks the key for 30 s, doubling up to 15 minutes.
// A key is forgotten 15 minutes after its last failure, or at once on a successful sign-in.

const FREE = 5;
const BASE_MS = 30_000;
const MAX_MS = 15 * 60_000;
const FORGET_MS = 15 * 60_000;

interface Entry {
  failures: number;
  last: number;
  lockedUntil: number;
}

export interface LoginLimiter {
  /** Milliseconds the caller must wait before trying again (0 when it may try now). */
  wait(keys: string[]): number;
  fail(keys: string[]): void;
  succeed(keys: string[]): void;
}

export function createLoginLimiter(): LoginLimiter {
  const entries = new Map<string, Entry>();

  function prune(now: number): void {
    for (const [key, e] of entries) if (now - e.last > FORGET_MS && now >= e.lockedUntil) entries.delete(key);
  }

  return {
    wait(keys) {
      const now = Date.now();
      prune(now);
      return Math.max(0, ...keys.map((k) => (entries.get(k)?.lockedUntil ?? 0) - now));
    },
    fail(keys) {
      const now = Date.now();
      for (const key of keys) {
        const e = entries.get(key) ?? { failures: 0, last: now, lockedUntil: 0 };
        e.failures += 1;
        e.last = now;
        if (e.failures > FREE) e.lockedUntil = now + Math.min(MAX_MS, BASE_MS * 2 ** (e.failures - FREE - 1));
        entries.set(key, e);
      }
    },
    succeed(keys) {
      for (const key of keys) entries.delete(key);
    },
  };
}
