#!/usr/bin/env node
// Import mail accounts from Mailspring (macOS) into a reemail server.
//
//   node import-mailspring.mjs --server https://reemail.example [--email you@example.com] [--dry-run]
//
// Run it in Terminal.app. It asks for your reemail sign-in (the password is not shown as you type),
// reads Mailspring's account settings and its encrypted passwords on this Mac (macOS asks once for
// permission to use the "Mailspring Safe Storage" key in your Keychain), and adds each account to reemail. reemail tests each account
// before saving it. Passwords are sent only to the reemail server named in --server and are
// never printed. Mailspring itself is only read, never changed.
//
// No dependencies: Node 20 or later.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pbkdf2Sync, createDecipheriv } from 'node:crypto';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

function arg(name) {
  const i = process.argv.indexOf('--' + name);
  return i === -1 ? null : process.argv[i + 1] ?? null;
}
const dryRun = process.argv.includes('--dry-run');
const server = arg('server');
if (!dryRun && !server) {
  console.error('usage: node import-mailspring.mjs --server <reemail url> [--email <your reemail sign-in>] [--dry-run]');
  process.exit(2);
}
if (platform() !== 'darwin') throw new Error('This importer reads Mailspring on macOS only.');

// ── read Mailspring ──
const configPath = join(homedir(), 'Library/Application Support/Mailspring/config.json');
const config = JSON.parse(readFileSync(configPath, 'utf8'));
const msAccounts = config['*'].accounts;
if (!Array.isArray(msAccounts) || msAccounts.length === 0) throw new Error('No accounts found in ' + configPath);

/** Mailspring keeps passwords as JSON encrypted with Electron safeStorage (Chromium's macOS "v10" format). */
function mailspringSecrets() {
  const data = config['*'].credentials?.data;
  if (!data) throw new Error('Mailspring has no stored credentials in ' + configPath);
  const blob = Buffer.from(Array.from({ length: Object.keys(data).length }, (_, i) => data[i]));
  if (blob.subarray(0, 3).toString('latin1') !== 'v10') throw new Error('Mailspring credentials are not in the expected "v10" format');
  const keychainSecret = execFileSync('security', ['find-generic-password', '-w', '-s', 'Mailspring Safe Storage'], { encoding: 'utf8' }).replace(/\n$/, '');
  const key = pbkdf2Sync(keychainSecret, 'saltysalt', 1003, 16, 'sha1');
  const decipher = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  return JSON.parse(Buffer.concat([decipher.update(blob.subarray(3)), decipher.final()]).toString('utf8'));
}

function tlsMode(value, what) {
  if (value === 'SSL / TLS') return 'tls';
  if (value === 'STARTTLS') return 'starttls';
  throw new Error(`${what}: Mailspring security setting "${value}" is not supported by reemail (it needs TLS or STARTTLS)`);
}

/** Ask on the terminal; with hidden, what is typed is not echoed. */
function ask(question, hidden) {
  return new Promise((resolve) => {
    let muted = false;
    const output = new Writable({ write(chunk, enc, done) { if (!muted) process.stdout.write(chunk, enc); done(); } });
    const rl = createInterface({ input: process.stdin, output, terminal: true });
    rl.question(question, (answer) => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(answer.trim()); });
    muted = hidden;
  });
}

// Sign in to reemail first, so a typo is caught before macOS asks about the Keychain.
const base = dryRun ? null : server.replace(/\/+$/, '');
let cookie = null;
if (!dryRun) {
  const email = arg('email') || await ask('reemail sign-in email: ', false);
  const password = await ask('reemail password: ', true);
  const res = await fetch(base + '/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ email, password })
  });
  if (!res.ok) throw new Error('reemail did not accept that sign-in: ' + ((await res.json()).error || res.status));
  cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  console.log('Signed in to reemail. Reading Mailspring (macOS may ask about the Keychain now; choose Allow).');
}

const secrets = mailspringSecrets();
const accounts = msAccounts.map((a) => {
  if (a.provider !== 'imap') throw new Error(`${a.emailAddress}: provider "${a.provider}" is not plain IMAP; add it to reemail by hand`);
  const s = a.settings;
  const imapPassword = secrets[`${a.emailAddress}-imap`];
  const smtpPassword = secrets[`${a.emailAddress}-smtp`];
  if (typeof imapPassword !== 'string') throw new Error(`${a.emailAddress}: no IMAP password in Mailspring's store`);
  if (typeof smtpPassword !== 'string') throw new Error(`${a.emailAddress}: no SMTP password in Mailspring's store`);
  return {
    email: a.emailAddress,
    name: a.name,
    imap: { host: s.imap_host, port: Number(s.imap_port), tls: tlsMode(s.imap_security, a.emailAddress + ' IMAP'), username: s.imap_username, password: imapPassword },
    smtp: { host: s.smtp_host, port: Number(s.smtp_port), tls: tlsMode(s.smtp_security, a.emailAddress + ' SMTP'), username: s.smtp_username, password: smtpPassword }
  };
});

console.log(`Found ${accounts.length} account(s) in Mailspring:`);
for (const a of accounts) console.log(`  ${a.email}  (IMAP ${a.imap.host}:${a.imap.port} ${a.imap.tls}, SMTP ${a.smtp.host}:${a.smtp.port} ${a.smtp.tls})`);
if (dryRun) {
  console.log('Dry run: nothing was sent anywhere.');
  process.exit(0);
}

// ── talk to reemail ──
async function call(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', cookie, origin: base },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const err = new Error(`${method} ${path} failed with ${res.status}: ${json && json.error ? json.error : text}`);
    err.status = res.status;
    err.body = json;
    throw err;
  }
  return json;
}

const existing = new Set((await call('GET', '/api/accounts')).map((a) => a.email.toLowerCase()));

let added = 0, skipped = 0, failed = 0;
for (const a of accounts) {
  if (existing.has(a.email.toLowerCase())) {
    console.log(`  ${a.email}: already in reemail, left as it is`);
    skipped++;
    continue;
  }
  try {
    await call('POST', '/api/accounts', a);
    console.log(`  ${a.email}: added`);
    added++;
  } catch (err) {
    // A refused account (its connection test failed) is reported and the others still go in.
    if (err.status !== 422) throw err;
    const t = err.body && err.body.test;
    const why = t ? [t.imap.ok ? null : 'IMAP: ' + t.imap.error, t.smtp.ok ? null : 'SMTP: ' + t.smtp.error].filter(Boolean).join('; ') : err.message;
    console.log(`  ${a.email}: not added (${why})`);
    failed++;
  }
}
console.log(`Done: ${added} added, ${skipped} already there, ${failed} not added.`);
if (failed) process.exit(1);
