// The undo and redo lists, per user and on the server (so undo works across devices). Each entry is a step (see
// step.ts) with the label undo and redo show and the place the app was on when the step was taken (a JSON object the
// app makes up; the server stores it, hands it back on undo and redo, and never looks inside). Actions that change something push onto the undo list and empty the redo
// list; undo moves the latest undo entry to the redo list, and redo moves it back, each time as the step that move
// itself made. An entry always holds at least one change.
import type { DB } from '../db.ts';
import type { Change } from './step.ts';

export type List = 'undo' | 'redo';

/** Each list keeps the latest this many steps. */
const KEEP = 50;

export interface Entry {
  id: number;
  label: string;
  place: Record<string, unknown>;
  changes: Change[];
}

export function push(db: DB, userId: string, list: List, label: string, place: Record<string, unknown>, changes: Change[]): void {
  db.prepare('INSERT INTO history (user_id, list, label, place_json, changes_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(userId, list, label, JSON.stringify(place), JSON.stringify(changes), Date.now());
  db.prepare(`DELETE FROM history WHERE user_id = ? AND list = ? AND id NOT IN
    (SELECT id FROM history WHERE user_id = ? AND list = ? ORDER BY id DESC LIMIT ${KEEP})`).run(userId, list, userId, list);
}

/** The latest entry of a list, or null when the list is empty (the caller answers that there is nothing to undo or redo). */
export function latestOrNull(db: DB, userId: string, list: List): Entry | null {
  const row = db.prepare('SELECT id, label, place_json, changes_json FROM history WHERE user_id = ? AND list = ? ORDER BY id DESC LIMIT 1')
    .get(userId, list) as { id: number; label: string; place_json: string; changes_json: string } | undefined;
  if (row === undefined) return null;
  return { id: row.id, label: row.label, place: JSON.parse(row.place_json), changes: JSON.parse(row.changes_json) };
}

/** The label of the latest entry of a list, or null when the list is empty (the app shows no undo or redo then). */
export function labelOrNull(db: DB, userId: string, list: List): string | null {
  const row = db.prepare('SELECT label FROM history WHERE user_id = ? AND list = ? ORDER BY id DESC LIMIT 1').get(userId, list) as
    { label: string } | undefined;
  return row === undefined ? null : row.label;
}

export function drop(db: DB, id: number): void {
  db.prepare('DELETE FROM history WHERE id = ?').run(id);
}

export function clearList(db: DB, userId: string, list: List): void {
  db.prepare('DELETE FROM history WHERE user_id = ? AND list = ?').run(userId, list);
}

/** Forget both lists, e.g. when a mail account is removed and its rows go with it. */
export function clearHistory(db: DB, userId: string): void {
  db.prepare('DELETE FROM history WHERE user_id = ?').run(userId);
}
