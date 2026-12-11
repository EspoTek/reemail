// A small fake IMAP server on 127.0.0.1 for the mail engine tests: just enough of RFC 3501 (plus MOVE, UIDPLUS and
// IDLE) for ImapFlow, and a record of every command so tests can prove what was and was not changed. Mailboxes
// opened with EXAMINE refuse every write, as a real server does. Every person and address used with it is invented.
import type { AddressInfo } from 'node:net';
import tls from 'node:tls';
import getTLSOptions from 'smtp-server/lib/tls-options.js';

/** The fake's one login: user "sam" with this password. */
export const PASSWORD = 'local-test-password';

export interface FakeMessage { uid: number; flags: Set<string>; internalDate: Date; raw: Buffer }
export interface FakeBox { name: string; uidvalidity: number; uidnext: number; messages: FakeMessage[]; attrs: string }
interface Conn { socket: tls.TLSSocket; selected: string | null; readOnly: boolean; stalled: boolean }

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function tokens(s: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] === ' ') { i++; continue; }
    if (s[i] === '"') {
      let v = '';
      i++;
      while (i < s.length && s[i] !== '"') { if (s[i] === '\\') i++; v += s[i]; i++; }
      i++;
      out.push(v);
    } else if (s[i] === '(') {
      let depth = 0;
      const start = i;
      do { if (s[i] === '(') depth++; if (s[i] === ')') depth--; i++; } while (depth > 0 && i < s.length);
      out.push(s.slice(start, i));
    } else {
      const start = i;
      while (i < s.length && s[i] !== ' ') i++;
      out.push(s.slice(start, i));
    }
  }
  return out;
}

export class FakeImap {
  boxes = new Map<string, FakeBox>();
  /** Every command name the client sent, e.g. 'EXAMINE', 'UID FETCH', 'APPEND'. */
  commands: string[] = [];
  /** Every command with its arguments, except LOGIN (which carries the password), e.g. 'SELECT INBOX'. */
  lines: string[] = [];
  appended: Buffer[] = [];
  /** What the server advertises. MOVE and UIDPLUS can be taken away to test the fallbacks. */
  caps = ['IMAP4rev1', 'IDLE', 'UIDPLUS', 'MOVE'];
  /** Whether MOVE and COPY answer with COPYUID (the new UIDs). */
  reportCopyUid = true;
  /** When set, MOVE and COPY are refused with this text. */
  refuseMoves: string | null = null;
  /** When set, STORE (a flag change) is refused with this text. */
  refuseFlags: string | null = null;
  conns = new Set<Conn>();
  server: tls.Server;
  port = 0;

  constructor() {
    this.boxes.set('INBOX', { name: 'INBOX', uidvalidity: 11, uidnext: 1, messages: [], attrs: '\\HasNoChildren' });
    this.boxes.set('Sent', { name: 'Sent', uidvalidity: 22, uidnext: 1, messages: [], attrs: '\\HasNoChildren \\Sent' });
    this.boxes.set('Drafts', { name: 'Drafts', uidvalidity: 33, uidnext: 1, messages: [], attrs: '\\HasNoChildren \\Drafts' });
    const { key, cert } = getTLSOptions();
    this.server = tls.createServer({ key, cert }, socket => this.handle(socket));
  }

  async listen(): Promise<void> {
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', () => resolve()));
    this.port = (this.server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    for (const c of this.conns) c.socket.destroy();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }

  addBox(name: string, uidvalidity: number, attrs = '\\HasNoChildren'): FakeBox {
    const box = { name, uidvalidity, uidnext: 1, messages: [], attrs };
    this.boxes.set(name, box);
    return box;
  }

  add(boxName: string, raw: string | Buffer, opts: { seen?: boolean; date?: Date } = {}): FakeMessage {
    return this.insert(boxName, {
      flags: new Set(opts.seen ? ['\\Seen'] : []), internalDate: opts.date ?? new Date(),
      raw: Buffer.isBuffer(raw) ? raw : Buffer.from(raw.replace(/\r?\n/g, '\r\n')),
    });
  }

  /** Moves a message as another mail client would (no command from reemail). Returns its new UID. */
  moveAside(from: string, uid: number, to: string): number {
    const msg = this.take(from, uid);
    return this.insert(to, msg).uid;
  }

  /** Deletes a message as another mail client would. */
  remove(from: string, uid: number): void {
    this.take(from, uid);
  }

  /** The Message-IDs in a mailbox, in UID order. */
  ids(boxName: string): string[] {
    return this.boxes.get(boxName)!.messages.map(m => /^Message-ID: <([^>]+)>/im.exec(m.raw.toString('utf8'))![1]!);
  }

  dropAll(): void {
    for (const c of this.conns) c.socket.destroy();
  }

  /** Every open connection stops answering and stays open, as one dropped somewhere on the way does. New ones answer. */
  stallAll(): void {
    for (const c of this.conns) c.stalled = true;
  }

  private insert(boxName: string, m: { flags: Set<string>; internalDate: Date; raw: Buffer }): FakeMessage {
    const box = this.boxes.get(boxName)!;
    const msg = { uid: box.uidnext++, flags: new Set(m.flags), internalDate: m.internalDate, raw: m.raw };
    box.messages.push(msg);
    for (const c of this.conns) if (c.selected === boxName && !c.stalled) c.socket.write(`* ${box.messages.length} EXISTS\r\n`);
    return msg;
  }

  private take(boxName: string, uid: number): FakeMessage {
    const box = this.boxes.get(boxName)!;
    const at = box.messages.findIndex(m => m.uid === uid);
    if (at < 0) throw new Error(`fake IMAP: no UID ${uid} in ${boxName}`);
    const [msg] = box.messages.splice(at, 1);
    for (const c of this.conns) if (c.selected === boxName && !c.stalled) c.socket.write(`* ${at + 1} EXPUNGE\r\n`);
    return msg!;
  }

  private handle(socket: tls.TLSSocket): void {
    const conn: Conn = { socket, selected: null, readOnly: true, stalled: false };
    this.conns.add(conn);
    socket.on('close', () => this.conns.delete(conn));
    socket.on('error', () => this.conns.delete(conn));
    let buf = Buffer.alloc(0);
    let idleTag: string | null = null;
    let append: { tag: string; box: string; flags: string[]; size: number } | null = null;
    const write = (s: string | Buffer) => socket.write(s);
    const caps = () => this.caps.join(' ');
    write(`* OK [CAPABILITY ${caps()}] fake ready\r\n`);
    socket.on('data', (chunk: Buffer) => {
      if (conn.stalled) return;
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (append) {
          if (buf.length < append.size + 2) return;
          const raw = Buffer.from(buf.subarray(0, append.size));
          buf = buf.subarray(append.size + 2);
          const msg = this.add(append.box, raw, { seen: append.flags.includes('\\Seen') });
          this.appended.push(raw);
          const box = this.boxes.get(append.box)!;
          write(`${append.tag} OK [APPENDUID ${box.uidvalidity} ${msg.uid}] APPEND completed\r\n`);
          append = null;
          continue;
        }
        const eol = buf.indexOf('\r\n');
        if (eol < 0) return;
        const line = buf.subarray(0, eol).toString('utf8');
        buf = buf.subarray(eol + 2);
        if (idleTag) {
          if (line.toUpperCase() === 'DONE') { write(`${idleTag} OK IDLE terminated\r\n`); idleTag = null; }
          continue;
        }
        const [tag = '', name = '', ...rest] = line.split(' ');
        let cmd = name.toUpperCase();
        let args = rest.join(' ');
        if (cmd === 'UID') { cmd = 'UID ' + (rest[0] ?? '').toUpperCase(); args = rest.slice(1).join(' '); }
        this.commands.push(cmd);
        if (cmd !== 'LOGIN') this.lines.push(`${cmd} ${args}`.trim());
        const t = tokens(args);
        const has = (cap: string) => this.caps.includes(cap);
        const selected = () => this.boxes.get(conn.selected!)!;
        switch (cmd) {
          case 'CAPABILITY': write(`* CAPABILITY ${caps()}\r\n${tag} OK done\r\n`); break;
          case 'NOOP': write(`${tag} OK done\r\n`); break;
          case 'LOGIN':
            if (t[0] === 'sam' && t[1] === PASSWORD) write(`${tag} OK [CAPABILITY ${caps()}] logged in\r\n`);
            else write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)\r\n`);
            break;
          case 'LIST': case 'LSUB':
            if (t[1] === '') write(`* ${cmd} (\\Noselect) "/" ""\r\n`);
            else for (const b of this.boxes.values()) write(`* ${cmd} (${b.attrs}) "/" "${b.name}"\r\n`);
            write(`${tag} OK done\r\n`);
            break;
          case 'EXAMINE': case 'SELECT': {
            const box = this.boxes.get(t[0]!);
            if (!box) { write(`${tag} NO no such mailbox\r\n`); break; }
            conn.selected = box.name;
            conn.readOnly = cmd === 'EXAMINE';
            const permanent = conn.readOnly ? '()' : '(\\Seen \\Answered \\Flagged \\Deleted \\Draft)';
            write(`* FLAGS (\\Seen \\Answered \\Flagged \\Deleted \\Draft)\r\n* OK [PERMANENTFLAGS ${permanent}] ok\r\n* ${box.messages.length} EXISTS\r\n* 0 RECENT\r\n`);
            write(`* OK [UIDVALIDITY ${box.uidvalidity}] ok\r\n* OK [UIDNEXT ${box.uidnext}] ok\r\n${tag} OK [${conn.readOnly ? 'READ-ONLY' : 'READ-WRITE'}] done\r\n`);
            break;
          }
          case 'IDLE': idleTag = tag; write('+ idling\r\n'); break;
          case 'UID SEARCH': {
            const box = selected();
            const hits = box.messages.filter(m => this.matches(box, m, t)).map(m => m.uid);
            write(`* SEARCH${hits.map(u => ' ' + u).join('')}\r\n${tag} OK done\r\n`);
            break;
          }
          case 'UID FETCH': {
            const box = selected();
            const set = this.uidSet(box, t[0]!);
            const items = t[1]!.replace(/^\(|\)$/g, '').toUpperCase().split(' ');
            box.messages.forEach((m, i) => {
              if (!set(m.uid)) return;
              const parts: (string | Buffer)[] = [`* ${i + 1} FETCH (UID ${m.uid}`];
              if (items.includes('FLAGS')) parts.push(` FLAGS (${[...m.flags].join(' ')})`);
              if (items.includes('RFC822.SIZE')) parts.push(` RFC822.SIZE ${m.raw.length}`);
              if (items.includes('INTERNALDATE')) {
                const d = m.internalDate;
                parts.push(` INTERNALDATE "${String(d.getUTCDate()).padStart(2, '0')}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()} ${d.toISOString().slice(11, 19)} +0000"`);
              }
              if (items.includes('ENVELOPE')) parts.push(` ENVELOPE ${this.envelope(m)}`);
              if (items.includes('BODY.PEEK[]')) parts.push(` BODY[] {${m.raw.length}}\r\n`, m.raw);
              parts.push(')\r\n');
              write(Buffer.concat(parts.map(p => (Buffer.isBuffer(p) ? p : Buffer.from(p)))));
            });
            write(`${tag} OK done\r\n`);
            break;
          }
          case 'UID MOVE': case 'UID COPY': {
            if (cmd === 'UID MOVE' && !has('MOVE')) { write(`${tag} BAD MOVE is not supported\r\n`); break; }
            if (conn.readOnly && cmd === 'UID MOVE') { write(`${tag} NO [READ-ONLY] mailbox is read-only\r\n`); break; }
            if (this.refuseMoves !== null) { write(`${tag} NO ${this.refuseMoves}\r\n`); break; }
            const box = selected();
            const dest = this.boxes.get(t[1]!);
            if (!dest) { write(`${tag} NO [TRYCREATE] no such mailbox\r\n`); break; }
            const set = this.uidSet(box, t[0]!);
            const picked = box.messages.filter(m => set(m.uid));
            const pairs = picked.map(m => [m.uid, this.insert(dest.name, m).uid] as const);
            if (cmd === 'UID MOVE') for (const m of picked) this.take(box.name, m.uid);
            const code = this.reportCopyUid && has('UIDPLUS') && pairs.length > 0
              ? `[COPYUID ${dest.uidvalidity} ${pairs.map(p => p[0]).join(',')} ${pairs.map(p => p[1]).join(',')}] ` : '';
            write(`${tag} OK ${code}done\r\n`);
            break;
          }
          case 'UID STORE': {
            if (conn.readOnly) { write(`${tag} NO [READ-ONLY] mailbox is read-only\r\n`); break; }
            if (this.refuseFlags !== null) { write(`${tag} NO ${this.refuseFlags}\r\n`); break; }
            const box = selected();
            const set = this.uidSet(box, t[0]!);
            const op = t[1]!.toUpperCase();
            const flags = t[2]!.replace(/^\(|\)$/g, '').split(' ').filter(Boolean);
            box.messages.forEach((m, i) => {
              if (!set(m.uid)) return;
              if (op.startsWith('+')) for (const f of flags) m.flags.add(f);
              else if (op.startsWith('-')) for (const f of flags) m.flags.delete(f);
              else m.flags = new Set(flags);
              if (!op.endsWith('.SILENT')) write(`* ${i + 1} FETCH (UID ${m.uid} FLAGS (${[...m.flags].join(' ')}))\r\n`);
            });
            write(`${tag} OK done\r\n`);
            break;
          }
          case 'UID EXPUNGE': case 'EXPUNGE': {
            if (cmd === 'UID EXPUNGE' && !has('UIDPLUS')) { write(`${tag} BAD UID EXPUNGE needs UIDPLUS\r\n`); break; }
            if (conn.readOnly) { write(`${tag} NO [READ-ONLY] mailbox is read-only\r\n`); break; }
            const box = selected();
            const set = cmd === 'UID EXPUNGE' ? this.uidSet(box, t[0]!) : () => true;
            for (const m of box.messages.filter(x => x.flags.has('\\Deleted') && set(x.uid))) this.take(box.name, m.uid);
            write(`${tag} OK done\r\n`);
            break;
          }
          case 'APPEND': {
            const size = /\{(\d+)\+?\}$/.exec(args);
            append = { tag, box: t[0]!, flags: t[1]!.startsWith('(') ? t[1]!.slice(1, -1).split(' ') : [], size: Number(size![1]) };
            if (!args.endsWith('+}')) write('+ go ahead\r\n');
            break;
          }
          case 'LOGOUT': write(`* BYE bye\r\n${tag} OK done\r\n`); socket.end(); break;
          default: write(`${tag} BAD not in this fake\r\n`);
        }
      }
    });
  }

  private uidSet(box: FakeBox, spec: string): (uid: number) => boolean {
    const max = box.messages.reduce((a, m) => Math.max(a, m.uid), 0);
    const ranges = spec.split(',').map(part => {
      const [a, b = a] = part.split(':').map(x => (x === '*' ? max : Number(x)));
      return [Math.min(a!, b!), Math.max(a!, b!)] as const;
    });
    return uid => ranges.some(([lo, hi]) => uid >= lo && uid <= hi);
  }

  /** Whether the message meets every criterion (RFC 3501 6.4.4): keys in a row are ANDed, OR and NOT take the next one or two. */
  private matches(box: FakeBox, m: FakeMessage, criteria: string[]): boolean {
    const text = m.raw.toString('utf8');
    const split = text.indexOf('\r\n\r\n');
    const head = (split < 0 ? text : text.slice(0, split)).replace(/\r\n(?=[ \t])/g, '');
    const body = split < 0 ? '' : text.slice(split + 4);
    const field = (name: string) => head.split('\r\n').filter(l => l.toLowerCase().startsWith(name + ':')).map(l => l.slice(name.length + 1)).join('\n');
    let i = 0;
    const one = (): boolean => {
      const tok = criteria[i++]!;
      if (tok.startsWith('(')) return this.matches(box, m, tokens(tok.slice(1, -1)));
      const key = tok.toUpperCase();
      switch (key) {
        case 'ALL': return true;
        case 'UID': return this.uidSet(box, criteria[i++]!)(m.uid);
        case 'SINCE': {
          const [d, mon, y] = criteria[i++]!.split('-');
          return m.internalDate.getTime() >= Date.UTC(Number(y), MONTHS.indexOf(mon!), Number(d));
        }
        case 'HEADER': {
          const name = criteria[i++]!.toLowerCase();
          const value = criteria[i++]!.toLowerCase();
          return head.toLowerCase().split('\r\n').some(l => l.startsWith(name + ':') && l.includes(value));
        }
        case 'SUBJECT': case 'FROM': case 'TO': case 'CC': return field(key.toLowerCase()).toLowerCase().includes(criteria[i++]!.toLowerCase());
        case 'BODY': return body.toLowerCase().includes(criteria[i++]!.toLowerCase());
        // Both sides are read before either is used, so the criteria after them line up.
        case 'OR': { const a = one(); const b = one(); return a || b; }
        case 'NOT': return !one();
        default: throw new Error(`fake IMAP: search key ${key} not supported`);
      }
    };
    let all = true;
    while (i < criteria.length) if (!one()) all = false;
    return all;
  }

  /** The message's ENVELOPE (RFC 3501 7.4.2), from its header fields. */
  envelope(m: FakeMessage): string {
    const text = m.raw.toString('utf8');
    const head = text.slice(0, Math.max(0, text.indexOf('\r\n\r\n'))).replace(/\r\n(?=[ \t])/g, '');
    const value = (name: string) => head.split('\r\n').find(l => l.toLowerCase().startsWith(name + ':'))?.slice(name.length + 1).trim();
    const str = (v: string | undefined) => (v === undefined ? 'NIL' : `"${v.replace(/[\\"]/g, c => '\\' + c)}"`);
    const addrs = (v: string | undefined) => {
      if (v === undefined) return 'NIL';
      return '(' + v.split(',').map(a => {
        const angle = /^\s*(.*?)\s*<([^@>]+)@([^>]+)>\s*$/.exec(a);
        const bare = /^\s*([^@\s]+)@(\S+)\s*$/.exec(a);
        if (angle) return `(${str(angle[1] || undefined)} NIL ${str(angle[2])} ${str(angle[3])})`;
        if (bare) return `(NIL NIL ${str(bare[1])} ${str(bare[2])})`;
        throw new Error(`fake IMAP: can't read the address ${a}`);
      }).join('') + ')';
    };
    const from = addrs(value('from'));
    return `(${str(value('date'))} ${str(value('subject'))} ${from} ${from} ${value('reply-to') === undefined ? from : addrs(value('reply-to'))} ` +
      `${addrs(value('to'))} ${addrs(value('cc'))} NIL ${str(value('in-reply-to'))} ${str(value('message-id'))})`;
  }
}

/** A plain-text email. */
export function eml(o: { id: string; from: string; to?: string; subject: string; date: Date; inReplyTo?: string; body?: string }): string {
  return [
    `From: ${o.from}`, `To: ${o.to ?? 'Sam Ortega <sam@example.com>'}`, `Subject: ${o.subject}`, `Date: ${o.date.toUTCString()}`,
    `Message-ID: <${o.id}>`, ...(o.inReplyTo ? [`In-Reply-To: <${o.inReplyTo}>`] : []), 'Content-Type: text/plain; charset=utf-8', '', o.body ?? 'Hello.', '',
  ].join('\n');
}

export async function waitFor(what: string, check: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 25));
  }
}
