// One step of the undo history: what a batch of triage actions changed, or what an undo or a redo changed, so it can
// be taken back exactly. Actions, undo and redo all record what they change in this one format.
//
// Each touched row is recorded once, in first-touch order:
//   update  the columns the step changed, with their value before the step and after it
//   insert  a row the step inserted, as it was at the end of the step
//   delete  a row the step deleted, as it was before the step
// Taking a step back (revert) works through its changes backwards. An update puts a column's earlier value back only
// while the column still holds the value the step gave it: a column something else has changed since (new mail making
// a thread unread or bringing it back to new mail, opening a thread lifting a kick) keeps that newer value, so taking a
// step back never clobbers mail that arrived after it. A row the step inserted is deleted; a row it deleted comes back.
// Undo reverts the latest step and records what that changed as a step on the redo list; redo reverts that in turn.
import type { DB } from '../db.ts';

export type Table = 'threads' | 'waits' | 'buckets' | 'todos';
export type Val = string | number | null;
export type Row = Record<string, Val>;

export type Change =
  | { op: 'update'; table: Table; id: string; cols: Record<string, [before: Val, after: Val]> }
  | { op: 'insert'; table: Table; row: Row }
  | { op: 'delete'; table: Table; row: Row };

/** Which rows a step (or its undo or redo) touched, for the events sent to clients and the mail-server changes. */
export interface Touched {
  threads: Set<string>;
  buckets: boolean;
  waits: boolean;
  todos: boolean;
  /** The status each updated thread had before the step (or its undo) changed it: Done and Bin move mail on the server. */
  statusBefore: Map<string, string>;
  /** Whether each updated thread was unread before the step (or its undo) changed it: mail read in reemail is marked read on the server. */
  unreadBefore: Map<string, boolean>;
}

export function noneTouched(): Touched {
  return { threads: new Set(), buckets: false, waits: false, todos: false, statusBefore: new Map(), unreadBefore: new Map() };
}

function noteStatus(touched: Touched, table: Table, id: string, current: Row): void {
  if (table !== 'threads') return;
  if (!touched.statusBefore.has(id)) touched.statusBefore.set(id, current['status'] as string);
  if (!touched.unreadBefore.has(id)) touched.unreadBefore.set(id, current['unread'] === 1);
}

/** A wait pulls the thread it points at into the active set, so touching a wait touches that thread too. */
function touch(touched: Touched, table: Table, id: string, row: Row): void {
  if (table === 'threads') touched.threads.add(id);
  else if (table === 'buckets') touched.buckets = true;
  else if (table === 'todos') touched.todos = true;
  else {
    touched.waits = true;
    const threadId = row['thread_id'];
    if (typeof threadId === 'string') touched.threads.add(threadId);
  }
}

function readRow(db: DB, table: Table, id: string): Row | undefined {
  return db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as Row | undefined;
}

/** A row a step recorded must still be there: every insert and delete of these tables goes through a step, and
 *  removing a mail account (whose rows go with it) clears the history. */
function existingRow(db: DB, table: Table, id: string): Row {
  const row = readRow(db, table, id);
  if (row === undefined) throw new Error(`reemail: the ${table} row ${id} that a step recorded is gone`);
  return row;
}

function writeCols(db: DB, table: Table, id: string, cols: Row): void {
  const names = Object.keys(cols);
  const set = names.map((n) => `${n} = ?`);
  const values = names.map((n) => cols[n]!);
  if (table === 'threads') {
    set.push('updated_at = ?');
    values.push(Date.now());
  }
  db.prepare(`UPDATE ${table} SET ${set.join(', ')} WHERE id = ?`).run(...values, id);
}

function insertRow(db: DB, table: Table, row: Row): void {
  const names = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((n) => row[n]!));
}

export class Step {
  readonly touched = noneTouched();
  private readonly db: DB;
  private readonly order: string[] = [];
  private readonly before = new Map<string, { table: Table; id: string; cols: Row }>();
  private readonly inserted = new Map<string, { table: Table; id: string }>();
  private readonly deleted = new Map<string, { table: Table; row: Row }>();

  constructor(db: DB) {
    this.db = db;
  }

  private first(key: string): void {
    if (!this.order.includes(key)) this.order.push(key);
  }

  update(table: Table, id: string, cols: Row): void {
    const key = `${table}:${id}`;
    if (!this.inserted.has(key)) {
      const current = readRow(this.db, table, id);
      if (current === undefined) throw new Error(`reemail: step update on missing ${table} row ${id}`);
      let rec = this.before.get(key);
      if (rec === undefined) this.before.set(key, (rec = { table, id, cols: {} }));
      for (const c of Object.keys(cols)) if (!(c in rec.cols)) rec.cols[c] = current[c]!;
      noteStatus(this.touched, table, id, current);
      this.first(key);
    }
    writeCols(this.db, table, id, cols);
    touch(this.touched, table, id, existingRow(this.db, table, id));
  }

  insert(table: Table, row: Row & { id: string }): void {
    const key = `${table}:${row.id}`;
    insertRow(this.db, table, row);
    this.inserted.set(key, { table, id: row.id });
    this.first(key);
    touch(this.touched, table, row.id, row);
  }

  remove(table: Table, id: string): void {
    const key = `${table}:${id}`;
    const current = readRow(this.db, table, id);
    if (current === undefined) throw new Error(`reemail: step delete of missing ${table} row ${id}`);
    // Threads stop pointing at a bucket through the step before it goes. If the foreign key's ON DELETE SET NULL
    // cleared them instead, undo could not point them at it again.
    if (table === 'buckets' && this.db.prepare('SELECT 1 FROM threads WHERE bucket_id = ?').get(id) !== undefined) {
      throw new Error(`reemail: bucket ${id} is being deleted while threads still point at it`);
    }
    this.db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
    touch(this.touched, table, id, current);
    if (this.inserted.delete(key)) {
      this.order.splice(this.order.indexOf(key), 1);
      return;
    }
    const rec = this.before.get(key);
    this.before.delete(key);
    this.deleted.set(key, { table, row: { ...current, ...rec?.cols } });
    this.first(key);
  }

  /** What the step changed, in the order the rows were first touched. Empty when it changed nothing. */
  changes(): Change[] {
    const out: Change[] = [];
    for (const key of this.order) {
      const ins = this.inserted.get(key);
      const del = this.deleted.get(key);
      const rec = this.before.get(key);
      if (ins !== undefined) out.push({ op: 'insert', table: ins.table, row: existingRow(this.db, ins.table, ins.id) });
      else if (del !== undefined) out.push({ op: 'delete', table: del.table, row: del.row });
      else if (rec !== undefined) {
        const now = existingRow(this.db, rec.table, rec.id);
        const cols: Record<string, [Val, Val]> = {};
        for (const [c, was] of Object.entries(rec.cols)) if (now[c] !== was) cols[c] = [was, now[c]!];
        if (Object.keys(cols).length > 0) out.push({ op: 'update', table: rec.table, id: rec.id, cols });
      }
    }
    return out;
  }
}

/**
 * Take a recorded step back, working through its changes backwards (so a deleted bucket is back before its threads
 * point at it again). Returns the new step that records what this changed: empty when everything the step changed has
 * changed again since.
 */
export function revert(db: DB, changes: Change[]): Step {
  const step = new Step(db);
  for (const c of [...changes].reverse()) {
    if (c.op === 'update') {
      const current = existingRow(db, c.table, c.id);
      const back: Row = {};
      for (const [col, [before, after]] of Object.entries(c.cols)) if (current[col] === after) back[col] = before;
      if (Object.keys(back).length > 0) step.update(c.table, c.id, back);
    } else if (c.op === 'insert') {
      step.remove(c.table, c.row['id'] as string);
    } else {
      step.insert(c.table, c.row as Row & { id: string });
    }
  }
  return step;
}
