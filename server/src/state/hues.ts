// Bucket colours. Every bucket has a hue, picked when it is made so that it sits as far round the colour wheel as it
// can from the hue of every other bucket of the user's, across all their mail accounts, so no two buckets look alike.
// The hue is stored with the bucket and never changes; the web app draws it as an OKLCH hue, where equal angles look
// about equally far apart.
import type { DB } from '../db.ts';

/** The hues a bucket can have, in OKLCH degrees: 120 of them, 3° apart, starting at a calm blue. */
export const HUES: readonly number[] = Array.from({ length: 120 }, (_, i) => (250 + i * 3) % 360);

/** How far apart two hues are round the wheel, in degrees (0 to 180). */
function apart(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return Math.min(d, 360 - d);
}

/** The hue for a new bucket: the one in HUES furthest from its nearest hue in use, the earliest in HUES on a tie. */
export function pickHue(used: readonly number[]): number {
  let best = HUES[0]!;
  let bestGap = -1;
  for (const h of HUES) {
    let gap = 180;
    for (const u of used) gap = Math.min(gap, apart(h, u));
    if (gap > bestGap) {
      best = h;
      bestGap = gap;
    }
  }
  return best;
}

/** The hues of every bucket of this user's. */
export function huesInUse(db: DB, userId: string): number[] {
  return (db.prepare('SELECT hue FROM buckets WHERE user_id = ?').all(userId) as { hue: number }[]).map((b) => b.hue);
}

/**
 * Give every existing bucket a hue, user by user, in the order their buckets are shown (account by account), as if
 * they had been made in that order. For the migration that brought hues in.
 */
export function hueExistingBuckets(db: DB): void {
  const rows = db.prepare(`SELECT b.id, b.user_id FROM buckets b JOIN mail_accounts a ON a.id = b.account_id
    ORDER BY b.user_id, a.position, a.created_at, a.id, b.position, b.created_at, b.id`).all() as { id: string; user_id: string }[];
  const used = new Map<string, number[]>();
  const set = db.prepare('UPDATE buckets SET hue = ? WHERE id = ?');
  for (const r of rows) {
    const mine = used.get(r.user_id) ?? [];
    const hue = pickHue(mine);
    set.run(hue, r.id);
    mine.push(hue);
    used.set(r.user_id, mine);
  }
}
