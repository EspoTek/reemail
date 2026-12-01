// Is this address a reemail server? Asks for <address>/api/openapi.json and reads its info.title.
// The request goes through the window's own session (Chromium's network stack, the system's
// proxies and certificates), so an address that passes here also loads in the window.
import { net } from 'electron';
import compat from './compat.json' with { type: 'json' };

const TIMEOUT_MS = 10_000;
const TITLE = /^reemail\b/i;

// The address as typed, made into a server URL: https:// when no scheme is given, no trailing
// slash, no query or fragment. Returns null when it cannot be made into an http(s) URL.
export function serverUrlFrom(input) {
  const text = input.trim();
  const url = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) return null;
  url.search = '';
  url.hash = '';
  return url.href.replace(/\/+$/, '');
}

// GET a URL, following redirects, and resolve { status, url, body } where url is where it
// ended up. net.fetch cannot be used: its responses do not say where a redirect led.
function get(url, ses) {
  return new Promise((resolve, reject) => {
    let finalUrl = url;
    const req = net.request({ url, session: ses, redirect: 'manual', cache: 'no-store' });
    const timer = setTimeout(() => {
      req.abort();
      reject(new Error(`no answer within ${TIMEOUT_MS / 1000} s`));
    }, TIMEOUT_MS);
    const fail = (err) => {
      clearTimeout(timer);
      reject(err);
    };
    req.on('redirect', (_status, _method, redirectUrl) => {
      finalUrl = redirectUrl;
      req.followRedirect();
    });
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        clearTimeout(timer);
        resolve({ status: res.statusCode, url: finalUrl, body: Buffer.concat(chunks).toString('utf8') });
      });
      res.on('error', fail);
    });
    req.on('error', fail);
    req.end();
  });
}

// Resolves { ok: true, server } with the server URL to keep (after any redirect the server made,
// such as http to https), or { ok: false, reason } with reason 'unreachable' or 'not_reemail'.
export async function checkServer(input, ses) {
  const server = serverUrlFrom(input);
  if (!server) return { ok: false, reason: 'unreachable' };
  const target = `${server}/api/openapi.json`;

  let res;
  try {
    res = await get(target, ses);
  } catch (err) {
    console.warn(`reemail: no answer from ${new URL(target).origin}: ${err.message}`);
    return { ok: false, reason: 'unreachable' };
  }
  // A proxy in front of a server that is down (Tailscale serve, nginx) answers 502 or 504.
  if (res.status >= 500) return { ok: false, reason: 'unreachable' };
  if (res.status < 200 || res.status >= 300) return { ok: false, reason: 'not_reemail' };

  let doc;
  try {
    doc = JSON.parse(res.body);
  } catch (err) {
    if (err instanceof SyntaxError) return { ok: false, reason: 'not_reemail' };
    throw err;
  }
  const title = doc?.info?.title;
  if (typeof title !== 'string' || !TITLE.test(title)) return { ok: false, reason: 'not_reemail' };

  // Keep the origin the server settled on and the path that was typed.
  const settled = `${new URL(res.url).origin}${new URL(server).pathname}`.replace(/\/+$/, '');
  return { ok: true, server: settled };
}

// Resolves { ok: true } when the server was built for the same contract level as this app (compat.json, served by
// the server as GET /api/compat), or { ok: false, reason } with reason 'unreachable', 'app_old' (the server is newer:
// this app needs its update) or 'server_old' (the server needs updating). A server from before /api/compat answers
// 404 and is level 0.
export async function checkCompat(server, ses) {
  const target = `${server}/api/compat`;
  let res;
  try {
    res = await get(target, ses);
  } catch (err) {
    console.warn(`reemail: no answer from ${new URL(target).origin}: ${err.message}`);
    return { ok: false, reason: 'unreachable' };
  }
  if (res.status >= 500) return { ok: false, reason: 'unreachable' };
  let level;
  if (res.status === 404) {
    level = 0;
  } else if (res.status === 200) {
    level = JSON.parse(res.body).compat;
    if (!Number.isInteger(level)) throw new Error(`${target} answered without a whole-number "compat": ${res.body}`);
  } else {
    throw new Error(`${target} answered ${res.status}`);
  }
  if (level === compat.compat) return { ok: true };
  return { ok: false, reason: level > compat.compat ? 'app_old' : 'server_old' };
}
