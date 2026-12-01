// GET /api/contacts: the people to suggest when filling in To and Cc, made from the stored mail of every account.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../context.ts';
import type { DB } from '../db.ts';
import type { Person } from '../types.ts';
import { authOf } from '../auth/guard.ts';
import { ErrorSchema, PersonSchema, jsonSchema } from './schemas.ts';

const MAX_CONTACTS = 2000;

/** Local parts of addresses nobody writes to: no-reply senders, bounce handlers and the like. */
const NO_REPLY = /no-?reply|do-?not-?reply|mailer-?daemon|postmaster|bounce/;

function noReply(email: string): boolean {
  return NO_REPLY.test(email.slice(0, email.lastIndexOf('@')).replace(/[._]/g, '-'));
}

/** An address and a name the send routes would take. */
const sendable = (email: string): boolean => PersonSchema.shape.email.safeParse(email).success;
const usableName = (name: string): boolean => name !== '' && PersonSchema.shape.name.safeParse(name).success;

interface Seen {
  /** Emails you sent to this address (To or Cc). */
  sent: number;
  /** The latest email to or from this address, and the address as written there. */
  last: number;
  email: string;
  /** The latest display name used for this address (non-empty, and short enough to send back), and when. */
  name: string;
  nameAt: number;
}

interface Row { mine: number; from_name: string; from_email: string; to_json: string; cc_json: string; date: number }

/**
 * People you have written to (To and Cc of your own emails) come first, most written to first; then people who wrote
 * to you. Among equals, the more recent first. Addresses are compared ignoring case. Your own addresses, no-reply
 * style addresses and anything that is not a sendable address are left out.
 */
export function contacts(db: DB, userId: string): Person[] {
  const own = new Set((db.prepare('SELECT email FROM mail_accounts WHERE user_id = ?').all(userId) as { email: string }[])
    .map((a) => a.email.trim().toLowerCase()));
  const people = new Map<string, Seen>();
  const note = (p: Person, date: number, sent: boolean): void => {
    const email = p.email.trim();
    const key = email.toLowerCase();
    if (key === '' || own.has(key)) return;
    let seen = people.get(key);
    if (seen === undefined) people.set(key, (seen = { sent: 0, last: -Infinity, email, name: '', nameAt: -Infinity }));
    if (sent) seen.sent += 1;
    if (date >= seen.last) {
      seen.last = date;
      seen.email = email;
    }
    const name = p.name.trim();
    if (usableName(name) && date >= seen.nameAt) {
      seen.name = name;
      seen.nameAt = date;
    }
  };
  const rows = db.prepare(`SELECT m.mine, m.from_name, m.from_email, m.to_json, m.cc_json, m.date
    FROM messages m JOIN mail_accounts a ON a.id = m.account_id WHERE a.user_id = ?`).iterate(userId) as Iterable<Row>;
  for (const m of rows) {
    if (m.mine === 1) {
      for (const p of [...JSON.parse(m.to_json), ...JSON.parse(m.cc_json)] as Person[]) note(p, m.date, true);
    } else {
      note({ name: m.from_name, email: m.from_email }, m.date, false);
    }
  }
  const out: Person[] = [];
  const ranked = [...people.entries()].sort(([, a], [, b]) => b.sent - a.sent || b.last - a.last);
  for (const [key, seen] of ranked) {
    if (out.length === MAX_CONTACTS) break;
    if (noReply(key) || !sendable(seen.email)) continue;
    out.push({ name: seen.name, email: seen.email });
  }
  return out;
}

export function contactRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.get('/api/contacts', {
    config: { auth: 'full' },
    schema: {
      tags: ['mail'],
      summary: 'People to suggest for To and Cc',
      description: `Made from the stored mail of every account: people you have written to most first, then people who wrote to you, more recent first among equals. Your own addresses and no-reply addresses are left out. At most ${MAX_CONTACTS}.`,
      response: { 200: jsonSchema(z.object({ contacts: z.array(PersonSchema) }), 'output'), '4xx': jsonSchema(ErrorSchema, 'output') },
    },
  }, async (request) => ({ contacts: contacts(ctx.db, authOf(request).userId) }));
}
