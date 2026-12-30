/* reemail web app: window.RE, the same API surface the Ink mockup used (mockups/shared/core.js),
 * backed by the reemail server instead of a seed.
 *
 *   RE.start()        GET /api/auth/me, then the live stream. Resolves 'signin' | 'owner' | 'ready'.
 *   selectors         synchronous, over the in-memory state (accounts, buckets, untriaged, inBucket...).
 *   actions           applied to the in-memory state at once (so Ink's synchronous flow keeps working),
 *                     then sent as POST /api/actions. The server's answer and its events are the truth:
 *                     they replace what was applied, and actions still on their way are applied again on top.
 *   RE.on(fn)         fn(evt), evt.type: 'change' | 'arrival' | 'account' | 'undo' | 'connection' |
 *                     'error' | 'session'.
 *
 * Every state load comes from a { type: 'resync' } event: the stream sends one first on every (re)connect.
 * Threads that leave the active set stay known, with status 'left', so a screen that still points at one
 * can see it has gone instead of failing to find it.
 */
(function () {
  'use strict';

  var RE = (window.RE = {});
  var DAY = 86400000;
  var SCOPE_KEY = 'reemail:account';   // which account this device shows: per device, never on the server
  var LABEL_MAX = 120;                 // what the server accepts as an undo label

  // Browser storage is not always there: private windows and sandboxed viewers block it, and
  // reading it then throws. Probe once; without it the preferences live in memory for the session.
  var store = (function () {
    var memory = {};
    var persistent;
    try {
      localStorage.setItem('reemail:probe', '1');
      localStorage.removeItem('reemail:probe');
      persistent = true;
    } catch (blocked) {
      persistent = false;
    }
    return {
      persistent: persistent,
      get: function (key) { return persistent ? localStorage.getItem(key) : (key in memory ? memory[key] : null); },
      set: function (key, value) { if (persistent) localStorage.setItem(key, String(value)); else memory[key] = String(value); },
      remove: function (key) { if (persistent) localStorage.removeItem(key); else delete memory[key]; }
    };
  })();
  /** Small per-device preferences: RE.store.get / set / remove. Safe when storage is blocked. */
  RE.store = store;

  // ───────────────────────── dates ─────────────────────────

  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function ymd(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function parseYmd(s) { var p = s.split('-'); return new Date(+p[0], +p[1] - 1, +p[2]); }
  function startOfToday() { var d = new Date(); d.setHours(0, 0, 0, 0); return d; }
  function addDays(n) { var d = startOfToday(); d.setDate(d.getDate() + n); return ymd(d); }
  function daysUntil(s) { return Math.round((parseYmd(s) - startOfToday()) / DAY); }

  var WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var WEEKDAYS_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  // Words that mark a sender name as an organisation rather than a person.
  var ORG_WORDS = /^(the|of|and|from|office|dental|school|insurance|energy|water|support|team|program|programme|bank|council|city|library|books|print|studios?|coffee|mail|digest|review|console|post|brief|air|central|notifications?|seller|ads|store|shop|accounts?|billing|services?|co|inc|ltd|pty|group|developers?|calendar|weekly|daily|news|newsletter|australia|app|apps)$/i;

  var TITLE_WORDS = /^(aunt|auntie|aunty|uncle|nan|nana|nanna|gran|grandma|grandpa|grandad|cousin|dr|mr|mrs|ms|mx|miss|prof|sir|dame|father|sister|brother)\.?$/i;

  /** Does a sender name read as a person ("Jules Tan") rather than an organisation ("Passport Office")? */
  function personLike(name) {
    var words = String(name).trim().split(/\s+/);
    return words.length >= 2 && words.length <= 3 &&
      words.every(function (w) { return /^\p{L}[\p{L}'’.-]*$/u.test(w); }) &&
      !words.some(function (w) { return ORG_WORDS.test(w); });
  }

  RE.today = function () { return addDays(0); };
  RE.addDays = addDays;
  RE.daysUntil = daysUntil;

  RE.fmt = {
    /** Short "how long ago": now, 12m, 3h, Yesterday, Tue, 12 Nov. */
    when: function (ms) {
      var diff = Date.now() - ms;
      if (diff < 90 * 1000) return 'now';
      if (diff < 3600 * 1000) return Math.round(diff / 60000) + 'm';
      var d = new Date(ms);
      var days = Math.round((startOfToday() - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / DAY);
      if (days === 0) return Math.round(diff / 3600000) + 'h';
      if (days === 1) return 'Yesterday';
      if (days < 7) return WEEKDAYS[d.getDay()];
      return d.getDate() + ' ' + MONTHS[d.getMonth()];
    },
    /** Full, human date and time for the details disclosure: "Tue 1 Dec, 9:40am". */
    full: function (ms) {
      var d = new Date(ms);
      var h = d.getHours(), m = d.getMinutes();
      return WEEKDAYS[d.getDay()] + ' ' + d.getDate() + ' ' + MONTHS[d.getMonth()] + ', ' +
        (h % 12 || 12) + ':' + pad(m) + (h < 12 ? 'am' : 'pm');
    },
    /**
     * A due date as a label and a tone: { label, tone: 'late'|'today'|'soon'|'later', days }.
     * Labels: 'Since Sat' / 'Since 19 Nov' (passed), 'Yesterday', 'Today', 'Tomorrow', 'Friday', '24 Dec'.
     */
    due: function (dateStr) {
      if (!dateStr) return null;
      var days = daysUntil(dateStr);
      var d = parseYmd(dateStr);
      var label;
      if (days < -1) label = 'Since ' + (days > -7 ? WEEKDAYS[d.getDay()] : d.getDate() + ' ' + MONTHS[d.getMonth()]);
      else if (days === -1) label = 'Yesterday';
      else if (days === 0) label = 'Today';
      else if (days === 1) label = 'Tomorrow';
      else if (days < 7) label = WEEKDAYS_LONG[d.getDay()];
      else label = d.getDate() + ' ' + MONTHS[d.getMonth()];
      var tone = days < 0 ? 'late' : days === 0 ? 'today' : days <= 2 ? 'soon' : 'later';
      return { label: label, tone: tone, days: days };
    },
    /** Quick due-date choices for triage. Each: { key, label, sub, date }. */
    dueChoices: function () {
      var now = startOfToday();
      var dow = now.getDay();
      var out = [
        { key: 'today', label: 'Today', sub: sub(0), date: addDays(0) },
        { key: 'tomorrow', label: 'Tomorrow', sub: sub(1), date: addDays(1) }
      ];
      var toFri = 5 - dow;
      if (toFri >= 2) out.push({ key: 'friday', label: 'Friday', sub: sub(toFri), date: addDays(toFri) });
      var toMon = ((8 - dow) % 7) || 7;
      if (toMon >= 2) out.push({ key: 'monday', label: 'Next week', sub: sub(toMon), date: addDays(toMon) });
      return out;
      function sub(n) { var d = parseYmd(addDays(n)); return WEEKDAYS[d.getDay()] + ' ' + d.getDate() + ' ' + MONTHS[d.getMonth()]; }
    },
    initials: function (name) {
      var words = String(name).replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/).filter(Boolean);
      if (!words.length) return '?';
      return (words[0][0] + (words.length > 1 ? words[words.length - 1][0] : '')).toUpperCase();
    },
    /**
     * What to call a sender in a sentence: "Jules" for "Jules Tan", but the whole name for
     * anything that does not look like a person ("Passport Office", "The Weekly Brief", "Acme").
     */
    first: function (name) {
      var full = String(name).trim();
      var words = full.split(/\s+/);
      // "Aunt Rosa", "Dr Okafor": a title or a relation is not a first name on its own.
      if (personLike(full)) return TITLE_WORDS.test(words[0]) ? words[0] + ' ' + words[1] : words[0];
      if (full.length <= 20) return full;
      // A long organisation name: keep the leading words that fit ("Harbour Energy", "Northside Library").
      var kept = [words[0]];
      for (var i = 1; i < words.length && (kept.join(' ') + ' ' + words[i]).length <= 20; i++) kept.push(words[i]);
      while (kept.length > 1 && /^(of|the|and|from|for|[^\p{L}\p{N}]+)$/iu.test(kept[kept.length - 1])) kept.pop();
      return kept.join(' ').replace(/[^\p{L}\p{N})]+$/u, '');
    },
    /** "1 email" / "3 emails" */
    count: function (n, one, many) { return n + ' ' + (n === 1 ? one : (many || one + 's')); },
    /** A number as a word, for prose: 0 "no", 1 "one" ... 99 "ninety-nine". Larger numbers stay as digits. */
    words: function (n) {
      if (n !== Math.floor(n) || n < 0) throw new Error('reemail: fmt.words needs a whole number, got ' + n);
      if (n > 99) return String(n);
      if (n < 20) return SMALL_WORDS[n];
      return TENS_WORDS[Math.floor(n / 10)] + (n % 10 ? '-' + SMALL_WORDS[n % 10] : '');
    }
  };

  var SMALL_WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
    'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
  var TENS_WORDS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

  // ───────────────────────── html helpers ─────────────────────────

  RE.esc = function (s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };
  /** Strip server link markers (U+E000 text U+E001 url U+E002) back to plain text, e.g. for quotes. */
  RE.plainText = function (text) {
    return String(text || '')
      .replace(/\uE000([^\uE000\uE001\uE002]*)\uE001([^\uE000\uE001\uE002]*)\uE002/g, function (_, label, url) {
        return label || url;
      })
      .replace(/[\uE000-\uE002]/g, '');
  };
  function linkTag(label, url) {
    var clean = String(url || '').trim();
    var text = RE.esc(label || clean).replace(/\n/g, '<br>');
    if (!/^(?:https?:\/\/|mailto:)/i.test(clean)) return text;
    return '<a href="' + RE.esc(clean) + '" target="_blank" rel="noopener noreferrer">' + text + '</a>';
  }
  /** Trim trailing sentence punctuation and unmatched closing brackets off a bare URL. */
  function splitBareUrl(raw) {
    var url = raw, tail = '';
    while (url.length) {
      var ch = url.charAt(url.length - 1);
      if (/[.,;:!?'"`]/.test(ch)) {
        tail = ch + tail; url = url.slice(0, -1); continue;
      }
      if (ch === ')' || ch === ']' || ch === '}') {
        var open = ch === ')' ? '(' : ch === ']' ? '[' : '{';
        var oCount = 0, cCount = 0;
        for (var i = 0; i < url.length; i++) {
          if (url.charAt(i) === open) oCount++;
          else if (url.charAt(i) === ch) cCount++;
        }
        if (cCount > oCount) { tail = ch + tail; url = url.slice(0, -1); continue; }
      }
      break;
    }
    return { url: url, tail: tail };
  }
  function linkifyPlain(segment) {
    var clean = segment.replace(/[\uE000-\uE002]/g, '');
    var out = '', re = /https?:\/\/[^\s<>]+/gi, last = 0, m;
    while ((m = re.exec(clean)) !== null) {
      if (m.index > last) out += RE.esc(clean.slice(last, m.index)).replace(/\n/g, '<br>');
      var parts = splitBareUrl(m[0]);
      out += parts.url ? linkTag(parts.url, parts.url) : RE.esc(m[0]);
      if (parts.tail) out += RE.esc(parts.tail).replace(/\n/g, '<br>');
      last = m.index + m[0].length;
    }
    if (last < clean.length) out += RE.esc(clean.slice(last)).replace(/\n/g, '<br>');
    return out;
  }
  /** Plain-text email body -> escaped HTML paragraphs, with link markers and bare http(s) URLs as links. */
  RE.bodyHtml = function (text) {
    var marker = /\uE000([^\uE000\uE001\uE002]*)\uE001([^\uE000\uE001\uE002]*)\uE002/g;
    return String(text || '').split(/\n{2,}/).map(function (p) {
      var out = '', last = 0, m;
      marker.lastIndex = 0;
      while ((m = marker.exec(p)) !== null) {
        if (m.index > last) out += linkifyPlain(p.slice(last, m.index));
        out += linkTag(m[1], m[2]);
        last = m.index + m[0].length;
      }
      if (last < p.length) out += linkifyPlain(p.slice(last));
      return '<p>' + out + '</p>';
    }).join('');
  };
  /** HTML string -> element (first root node). */
  RE.h = function (html) {
    var t = document.createElement('template');
    t.innerHTML = html.trim();
    return t.content.firstElementChild;
  };
  /**
   * Keyboard helper. handler(key, event) gets a normalised key: 'a', '1', 'Enter', 'Escape',
   * 'ArrowLeft', ' ', and with modifiers 'mod+z', 'mod+shift+z', 'alt+c'. Typing in a field is ignored
   * (except Escape). Return true from the handler to preventDefault. Returns an unbind function.
   */
  var keyListeners = [];
  RE.keys = function (handler) {
    function onKey(e) {
      var t = e.target;
      var typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
      if (typing && e.key !== 'Escape') return;
      var key = e.key;
      // A modifier going down on its own is not a keystroke.
      if (key === 'Shift' || key === 'Meta' || key === 'Control' || key === 'Alt' || key === 'CapsLock') return;
      if (e.metaKey || e.ctrlKey) key = 'mod+' + (e.shiftKey ? 'shift+' : '') + key.toLowerCase();
      else if (e.altKey) {
        // On macOS Option+letter puts a symbol in e.key (Option+R is ®); use e.code for letter keys.
        var ak = /^Key([A-Z])$/.test(e.code || '') ? e.code.slice(3).toLowerCase() : key.toLowerCase();
        key = 'alt+' + (e.shiftKey ? 'shift+' : '') + ak;
      }
      if (handler(key, e) === true) e.preventDefault();
    }
    keyListeners.push(onKey);
    document.addEventListener('keydown', onKey);
    return function () {
      document.removeEventListener('keydown', onKey);
      keyListeners.splice(keyListeners.indexOf(onKey), 1);
    };
  };
  /**
   * Keys pressed in another document go to the same handlers: a same-origin frame (an email as it was sent) that has
   * the focus once it is clicked. The frame's document goes when the frame does, and its listeners with it.
   */
  RE.keysFrom = function (doc) {
    keyListeners.forEach(function (onKey) { doc.addEventListener('keydown', onKey); });
  };

  // ───────────────────────── talking to the server ─────────────────────────

  /** A request the server refused (status >= 400), or that never reached it (status 0). message is for people. */
  function ApiError(status, message, body) {
    var err = new Error(message);
    err.name = 'ApiError';
    err.status = status;
    err.body = body;
    return err;
  }

  /**
   * One request to the server. Resolves with the JSON answer; rejects with an ApiError carrying the
   * server's own sentence. A 401 while signed in means the session ended: the app is told once.
   */
  function api(method, path, body) {
    var init = { method: method, credentials: 'same-origin', headers: { accept: 'application/json' } };
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    return fetch(path, init).then(function (res) {
      return res.text().then(function (text) {
        var json = text ? JSON.parse(text) : null;
        if (res.ok) return json;
        if (!json || typeof json.error !== 'string') {
          throw ApiError(res.status, 'The server answered ' + res.status + ' to ' + method + ' ' + path + ' without saying why.', json);
        }
        if (res.status === 401 && (S || ready)) sessionEnded();
        throw ApiError(res.status, json.error, json);
      });
    }, function (netErr) {
      // fetch rejects only when the request never got an answer: the server or the network is down.
      if (!(netErr instanceof TypeError)) throw netErr;
      if (S) connectionLost();
      throw ApiError(0, 'connection lost', null);
    });
  }
  /** For the setup screens (accounts, discovery, setup tokens): the same request helper, nothing applied. */
  RE.request = api;

  /** Upload one file as an attachment to send later. Returns { promise, abort }. */
  RE.upload = function (file, onProgress) {
    var xhr = new XMLHttpRequest();
    var aborted = false;
    var promise = new Promise(function (resolve, reject) {
      var name = file && file.name ? file.name : 'attachment';
      xhr.open('POST', '/api/uploads?name=' + encodeURIComponent(name));
      xhr.withCredentials = true;
      xhr.setRequestHeader('Accept', 'application/json');
      xhr.setRequestHeader('Content-Type', (file && file.type) || 'application/octet-stream');
      if (xhr.upload && onProgress) {
        xhr.upload.onprogress = function (e) {
          if (e.lengthComputable && e.total > 0) onProgress(Math.round((e.loaded / e.total) * 100));
        };
      }
      xhr.onload = function () {
        var json = null;
        try { json = xhr.responseText ? JSON.parse(xhr.responseText) : null; } catch (_) {}
        if (xhr.status >= 200 && xhr.status < 300) { resolve(json); return; }
        if (xhr.status === 401 && (S || ready)) sessionEnded();
        var msg = json && typeof json.error === 'string'
          ? json.error
          : 'Could not upload ' + name + ' (status ' + xhr.status + ').';
        reject(ApiError(xhr.status, msg, json));
      };
      xhr.onerror = function () {
        if (aborted) return;
        if (S) connectionLost();
        reject(ApiError(0, 'connection lost', null));
      };
      xhr.onabort = function () {
        aborted = true;
        reject(ApiError(0, 'cancelled', null));
      };
      xhr.send(file);
    });
    return { promise: promise, abort: function () { aborted = true; xhr.abort(); } };
  };
  RE.deleteUpload = function (id) {
    return api('DELETE', '/api/uploads/' + encodeURIComponent(id));
  };

  // ───────────────────────── state ─────────────────────────

  var S = null;            // the signed-in state, or null before sign-in and after it ends
  var listeners = [];
  var stream = null;       // the EventSource
  var conn = 'ok';         // 'ok' | 'lost' | 'reconnecting' | 'back'
  var connTimer = null;
  var retryTimer = null;
  var pending = [];        // ONE FIFO queue for actions, open, undo and redo: { kind, label, locals, send, done }
  var inflight = false;
  var batch = null;        // collecting RE.batch actions: { actions, locals, place }
  var placeProvider = null;// function () -> place JSON object for the current screen
  var nextPlace = null;    // one-shot place override set via RE.at(place)
  var ready = null;        // { resolve, reject } while RE.start waits for the first state
  var emitTimer = null;
  var fetchingThreads = {};// thread ids an arrived wait points at that are being fetched
  var session = 0;         // goes up when a sign-in begins or ends: an answer for an earlier one is dropped

  function emit(evt) {
    listeners.slice().forEach(function (fn) { fn(evt); });
  }
  /** Several server events usually arrive together: draw once for all of them. */
  function emitSoon() {
    if (emitTimer !== null) return;
    emitTimer = setTimeout(function () { emitTimer = null; if (S) emit({ type: 'change', label: null }); }, 0);
  }

  /** Subscribe to changes. Returns unsubscribe. */
  RE.on = function (fn) {
    listeners.push(fn);
    return function () { listeners = listeners.filter(function (f) { return f !== fn; }); };
  };
  /** Register a fallback provider that returns the current screen's place object for undo/redo. */
  RE.setPlaceProvider = function (fn) { placeProvider = fn; };
  /** Supply the place object for the next action or RE.batch call (captured before UI state changes). */
  RE.at = function (place) { nextPlace = place; };

  function bucketOf(b) {
    if (typeof b.onEverythingHome !== 'boolean') throw new Error('reemail: bucket ' + b.id + ' came without onEverythingHome');
    return {
      id: b.id, accountId: b.accountId || null, name: b.name, position: typeof b.position === 'number' ? b.position : 0, hue: b.hue,
      onEverythingHome: b.onEverythingHome
    };
  }
  function accountOf(a) {
    return {
      id: a.id, email: a.email, name: a.name, short: a.short, label: a.short, position: a.position,
      syncState: a.syncState, syncError: a.syncError, lastSyncAt: a.lastSyncAt
    };
  }

  /** The account this device shows: what it chose before, else the first account, else everything. */
  function chooseScope(accounts) {
    var saved = store.get(SCOPE_KEY);
    if (saved === 'all') return 'all';
    // An account removed (here or on another device) since it was chosen: start from the first one again.
    if (saved !== null && accounts.some(function (a) { return a.id === saved; })) return saved;
    return accounts.length ? accounts[0].id : 'all';
  }

  /** A fresh snapshot from GET /api/state. Threads it no longer has keep 'done'/'trash' or become 'left'. */
  function build(snap) {
    var threads = snap.threads.slice();
    var known = {};
    threads.forEach(function (t) { known[t.id] = true; });
    if (S) S.threads.forEach(function (t) {
      if (!known[t.id]) {
        if (t.status !== 'done' && t.status !== 'trash' && t.status !== 'spam') t.status = 'left';
        threads.push(t);
      }
    });
    var accounts = snap.accounts.map(accountOf);
    S = {
      user: snap.user,
      accounts: accounts,
      buckets: (snap.buckets || []).map(bucketOf),
      threads: threads,
      waiting: (snap.waits || []).slice(),
      todos: Array.isArray(snap.todos) ? snap.todos.slice() : [],
      undoLabel: snap.undoLabel || null,
      redoLabel: snap.redoLabel || null,
      activeAccountId: chooseScope(accounts)
    };
    replay();
  }

  var loading = null;
  // Events that come in while a load is on its way. The snapshot may be older or newer than any of them;
  // applied in order on top of it they end where the server is, so none is lost.
  var held = null;
  /** GET /api/state. One asked for while another runs starts again after it. */
  function load() {
    if (loading) { loading.again = true; return; }
    if (held === null) held = [];
    var job = { again: false, session: session };
    loading = job;
    api('GET', '/api/state').then(function (snap) {
      if (job.session !== session) return;   // signed out (or in again) meanwhile
      loading = null;
      if (job.again) { load(); return; }
      var events = held;
      held = null;
      build(snap);
      events.forEach(applyEvent);
      replay();
      if (ready) { var r = ready; ready = null; r.resolve('ready'); }
      emit({ type: 'change', label: null });
    }, function (err) {
      if (job.session !== session) return;
      loading = null;
      held = null;
      if (ready) { var r = ready; ready = null; closeStream(); r.reject(err); return; }
      if (!S) return;   // the session ended meanwhile: the sign-in screen says so
      if (err.status === 0) return;   // the connection is lost: reconnecting loads again
      emit({ type: 'error', message: err.message });
    });
  }

  function threadById(id) {
    for (var i = 0; i < S.threads.length; i++) if (S.threads[i].id === id) return S.threads[i];
    return null;   // not known yet: callers that need it say so
  }

  function upsertThread(t) {
    for (var i = 0; i < S.threads.length; i++) {
      if (S.threads[i].id === t.id) { S.threads[i] = t; return; }
    }
    S.threads.push(t);
  }

  /** Apply one ServerEvent to the state. */
  function applyEvent(e) {
    switch (e.type) {
      case 'threads':
        e.threads.forEach(upsertThread);
        e.removedIds.forEach(function (id) {
          var t = threadById(id);
          if (t && t.status !== 'done' && t.status !== 'trash' && t.status !== 'spam') t.status = 'left';
        });
        return;
      case 'buckets': S.buckets = (e.buckets || []).map(bucketOf); return;
      case 'waits': S.waiting = (e.waits || []).slice(); return;
      case 'todos': S.todos = (e.todos || []).slice(); return;
      case 'accounts':
        S.accounts = (e.accounts || []).map(accountOf);
        if (S.activeAccountId !== 'all' && !S.accounts.some(function (a) { return a.id === S.activeAccountId; })) {
          S.activeAccountId = chooseScope(S.accounts);
        }
        return;
      case 'undo':
        S.undoLabel = e.label || null;
        if ('redoLabel' in e) S.redoLabel = e.redoLabel || null;
        return;
      case 'arrival': return;   // the waits event just before it carries the arrival
      case 'resync': throw new Error('reemail: a resync reached applyEvent; the stream handles it');
      default: return;
    }
  }

  /**
   * What the server says is the truth, but requests still on their way were already applied here and
   * the screen is drawn from them: apply them again on top, so nothing flickers back.
   */
  function replay() {
    pending.forEach(function (p) {
      if (p.locals) p.locals.forEach(function (fn) { fn(); });
      if (p.kind === 'action' && p.label) {
        S.undoLabel = p.label;
        S.redoLabel = null;
      }
    });
  }

  function applyEvents(events) {
    (events || []).forEach(applyEvent);
    replay();
  }

  // ───────────────────────── the live stream ─────────────────────────

  function setConnection(state) {
    if (conn === state) return;
    conn = state;
    clearTimeout(connTimer);
    if (state === 'back') connTimer = setTimeout(function () { conn = 'ok'; emit({ type: 'connection' }); }, 4000);
    emit({ type: 'connection' });
  }
  /** 'ok' | 'lost' | 'reconnecting' | 'back' (a short while after it returns). */
  RE.connection = function () { return conn; };

  function openStream() {
    var es = new EventSource('/api/events');
    stream = es;
    es.onopen = function () {
      if (conn !== 'ok') setConnection('back');
    };
    es.onmessage = function (m) {
      if (stream !== es) return;
      var e = JSON.parse(m.data);
      if (e.type === 'resync') { load(); return; }
      if (held !== null) { held.push(e); return; }
      if (!S) throw new Error('reemail: a ' + e.type + ' event came before the first state');
      applyEvent(e);
      replay();
      if (e.type === 'arrival') emit({ type: 'arrival' });
      else emitSoon();
    };
    es.onerror = function () {
      if (stream !== es) return;
      if (es.readyState === EventSource.CONNECTING) { setConnection('reconnecting'); return; }
      // Closed for good: the server is gone, or refused the stream (a sign-in that ended, say). Find out which.
      connectionLost();
    };
  }

  /**
   * A request got no answer, or the stream closed for good. One way back from either: say so, drop the
   * stream, and keep trying; the new stream's first event is a resync, which loads the server's state
   * (what was applied here meanwhile and never reached the server goes away then).
   */
  function connectionLost() {
    if (conn !== 'reconnecting') setConnection('lost');   // while trying again it says so, steadily
    if (stream) { stream.close(); stream = null; }
    retryLater();
  }

  function retryLater() {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(function () {
      if (!S && !ready) return;
      setConnection('reconnecting');
      api('GET', '/api/auth/me').then(function () { openStream(); }, function (err) {
        // 401: api() has ended the session. 0: api() has already scheduled the next try.
        if (err.status === 401 || err.status === 0) return;
        setConnection('lost');
        retryLater();
      });
    }, 3000);
  }

  function closeStream() {
    clearTimeout(retryTimer);
    if (stream) { stream.close(); stream = null; }
  }

  function sessionEnded() {
    closeStream();
    session++;
    loading = null;
    S = null;
    pending = []; inflight = false; batch = null; nextPlace = null; held = null;
    conn = 'ok';
    clearTimeout(connTimer);
    // Still starting up: the start itself answers "sign in".
    if (ready) { var r = ready; ready = null; r.resolve('signin'); return; }
    emit({ type: 'session', state: 'ended' });
  }

  // ───────────────────────── lifecycle ─────────────────────────

  /**
   * Find out where this browser stands. Resolves:
   *   'signin'  nobody is signed in here
   *   'owner'   the server has no owner yet (the first-run setup)
   *   'ready'   signed in, state loaded, live updates running
   */
  RE.start = function () {
    return api('GET', '/api/auth/me').then(function (me) {
      if (me.needsOwner === true) return 'owner';
      return begin();
    }, function (err) {
      if (err.status === 401) return 'signin';
      throw err;
    });
  };

  /** Signed in: the stream's first event is always a resync, and that load is the first state. */
  function begin() {
    session++;
    loading = null;
    return new Promise(function (resolve, reject) {
      ready = { resolve: resolve, reject: reject };
      openStream();
    });
  }

  /**
   * Sign in. Resolves 'code' when the login has two-step sign-in on and no code was given (sign in again with one),
   * otherwise as RE.start does.
   */
  RE.signIn = function (email, password, code) {
    var body = { email: email, password: password };
    if (code !== undefined) body.code = code;
    return api('POST', '/api/auth/login', body).then(function (res) {
      return res.needsCode === true ? 'code' : begin();
    });
  };
  RE.createOwner = function (claim, name, email, password) {
    return api('POST', '/api/auth/owner', { claim: claim, name: name, email: email, password: password }).then(begin);
  };
  RE.signOut = function () {
    return api('POST', '/api/auth/logout').then(function () {
      closeStream();
      session++;
      loading = null;
      S = null;
      pending = []; inflight = false; batch = null; nextPlace = null; held = null;
      conn = 'ok';
      clearTimeout(connTimer);
    });
  };
  /** Change the login's password. Every other sign-in of this login ends; this one stays. Resolves { signedOut }. */
  RE.changePassword = function (current, next) {
    return api('POST', '/api/auth/password', { currentPassword: current, newPassword: next });
  };
  /** Change the login's name and sign-in email. Resolves the user as it is now. */
  RE.changeProfile = function (current, name, email) {
    return api('PATCH', '/api/auth/me', { currentPassword: current, name: name, email: email }).then(function (user) {
      S.user = user;
      emitSoon();
      return user;
    });
  };
  /** A new secret for an authenticator app, not stored until RE.twoStepOn: { secret, uri }. */
  RE.twoStepSecret = function () { return api('POST', '/api/auth/two-step/secret'); };
  /** Turn two-step sign-in on. Resolves the recovery codes, which are never given out again. */
  RE.twoStepOn = function (current, secret, code) {
    return api('POST', '/api/auth/two-step', { currentPassword: current, secret: secret, code: code }).then(function (res) {
      S.user = Object.assign({}, S.user, { twoStep: { recoveryCodesLeft: res.recoveryCodes.length } });
      emitSoon();
      return res.recoveryCodes;
    });
  };
  /** Turn two-step sign-in off with the password and an app or recovery code. */
  RE.twoStepOff = function (current, code) {
    return api('DELETE', '/api/auth/two-step', { currentPassword: current, code: code }).then(function (user) {
      S.user = user;
      emitSoon();
      return user;
    });
  };
  /** Signed in and loaded. */
  RE.ready = function () { return S !== null; };
  RE.user = function () { return S.user; };

  // ───────────────────────── selectors ─────────────────────────

  function inScope(x) { return S.activeAccountId === 'all' || x.accountId === S.activeAccountId; }
  function byNewest(a, b) { return b.date - a.date; }
  function byDueThenNewest(a, b) {
    if (a.due && b.due) return a.due < b.due ? -1 : a.due > b.due ? 1 : b.date - a.date;
    if (a.due) return -1;
    if (b.due) return 1;
    return b.date - a.date;
  }
  /** Kicked mail goes after everything else, oldest kick first, in every order. */
  function kicksLast(fn) {
    return function (a, b) {
      if (a.kickedAt && b.kickedAt) return a.kickedAt - b.kickedAt;
      if (a.kickedAt) return 1;
      if (b.kickedAt) return -1;
      return fn(a, b);
    };
  }
  /**
   * New mail, to be sorted: a thread in no bucket yet, or one in a bucket that a reply came into since it was last
   * opened or filed. That one stays in its bucket too, and leaves new mail once it is sorted or opened.
   */
  function isNew(t) {
    return t.status === 'inbox' || (t.status === 'bucket' && t.unread);
  }
  RE.isNew = isNew;
  function countsFor(accountId) {
    var today = RE.today();
    var c = { untriaged: 0, due: 0, arrived: 0 };
    S.threads.forEach(function (t) {
      if (accountId !== 'all' && t.accountId !== accountId) return;
      if (isNew(t)) c.untriaged++;
      if (t.status === 'bucket' && t.due && t.due <= today) c.due++;
    });
    S.waiting.forEach(function (w) {
      if (accountId !== 'all' && w.accountId !== accountId) return;
      if (w.threadId && !w.acked) c.arrived++;
    });
    return c;
  }

  /** The id of the active account, or 'all'. */
  RE.scope = function () { return S.activeAccountId; };

  /** All accounts, each with { id, email, name, short, syncState, syncError, active, counts }. */
  RE.accounts = function () {
    return S.accounts.map(function (a) {
      return Object.assign({}, a, { active: a.id === S.activeAccountId, counts: countsFor(a.id) });
    });
  };

  /** The active account; for the unified view a pseudo-account { id: 'all', short: 'Everything', ... }. */
  RE.account = function () {
    if (S.activeAccountId === 'all') return RE.allAccount();
    var a = RE.accounts().filter(function (x) { return x.active; })[0];
    if (!a) throw new Error('reemail: the active account ' + S.activeAccountId + ' is not in the account list');
    return a;
  };

  RE.allAccount = function () {
    return {
      id: 'all', email: '', name: S.user.name, label: 'Everything', short: 'Everything',
      active: S.activeAccountId === 'all', counts: countsFor('all')
    };
  };

  RE.accountOf = function (threadOrWait) {
    var a = S.accounts.filter(function (x) { return x.id === threadOrWait.accountId; })[0];
    if (!a) throw new Error('reemail: no account ' + threadOrWait.accountId);
    return a;
  };

  /** Accounts in scope that are still fetching their mail for the first time. */
  RE.fetching = function () {
    return S.accounts.filter(function (a) {
      return (S.activeAccountId === 'all' || a.id === S.activeAccountId) && (a.syncState === 'new' || a.syncState === 'syncing');
    });
  };

  /**
   * Untriaged threads in scope. order: 'newest' (default) | 'oldest'. In Everything they come one mail account at a
   * time, in the accounts' order, so one account's new mail is cleared before the next account's.
   */
  RE.untriaged = function (order) {
    var within = order === 'oldest' ? function (a, b) { return a.date - b.date; } : byNewest;
    return S.threads.filter(function (t) { return isNew(t) && inScope(t); }).sort(function (a, b) {
      return acctOrder(a.accountId) - acctOrder(b.accountId) || within(a, b);
    });
  };

  function acctOrder(accountId) {
    for (var i = 0; i < S.accounts.length; i++) if (S.accounts[i].id === accountId) return i;
    return 9999;
  }
  function bucketView(b, scopeFilter) {
    var today = RE.today();
    var out = {
      id: b.id, accountId: b.accountId, name: b.name, position: b.position, hue: b.hue, onEverythingHome: b.onEverythingHome,
      count: 0, dueToday: 0, overdue: 0, nextDue: null
    };
    S.threads.forEach(function (t) {
      if (t.status !== 'bucket' || t.bucketId !== b.id) return;
      if (scopeFilter && !inScope(t)) return;
      out.count++;
      if (t.due) {
        if (t.due < today) out.overdue++;
        else if (t.due === today) out.dueToday++;
        if (!out.nextDue || t.due < out.nextDue) out.nextDue = t.due;
      }
    });
    return out;
  }
  /**
   * Buckets with counts: { id, accountId, name, position, hue, onEverythingHome, count, dueToday, overdue, nextDue }.
   * Pass accountId for a specific account's buckets (e.g. when sorting or moving a thread); omit it
   * for the account currently in view (or all accounts, ordered by account then position, when viewing Everything).
   */
  RE.buckets = function (accountId) {
    var target = accountId !== undefined ? accountId : S.activeAccountId;
    var list = S.buckets.filter(function (b) {
      if (target === 'all') return true;
      return !b.accountId || b.accountId === target;
    }).slice().sort(function (a, b) {
      if (a.accountId !== b.accountId) return acctOrder(a.accountId) - acctOrder(b.accountId);
      return a.position - b.position;
    });
    return list.map(function (b) { return bucketView(b, accountId === undefined); });
  };

  /**
   * The buckets on the home page in view: an account's home page shows all of its buckets, the Everything home page
   * only those put on it (onEverythingHome).
   */
  RE.homeBuckets = function () {
    var list = RE.buckets();
    if (S.activeAccountId !== 'all') return list;
    return list.filter(function (b) { return b.onEverythingHome; });
  };

  RE.bucketOrNull = function (id) {
    if (!S || !id) return null;
    for (var i = 0; i < S.buckets.length; i++) {
      if (S.buckets[i].id === id) return bucketView(S.buckets[i], false);
    }
    return null;
  };

  RE.bucket = function (id) {
    var b = RE.bucketOrNull(id);
    if (!b) throw new Error('reemail: no bucket ' + id);
    return b;
  };

  /** Total threads filed in a bucket across all accounts (for delete confirmation). */
  RE.bucketTotalCount = function (id) {
    var n = 0;
    S.threads.forEach(function (t) { if (t.status === 'bucket' && t.bucketId === id) n++; });
    return n;
  };

  /** 0-based index of a bucket within its own account, so its texture stays stable across views. */
  RE.bucketIndex = function (id) {
    var b = RE.bucketOrNull(id);
    if (!b) return 0;
    var siblings = RE.buckets(b.accountId || 'all');
    for (var i = 0; i < siblings.length; i++) if (siblings[i].id === id) return i;
    return 0;
  };

  // ── sort orders for lists of filed mail ──
  // 'action': action (due) date, soonest first, carried-over first; undated after; ties newest received first.
  // 'newest' / 'oldest': by when it was received. Kicked mail comes after all of it, in every order.
  var SORTERS = {
    action: kicksLast(byDueThenNewest),
    newest: kicksLast(function (a, b) { return b.date - a.date; }),
    oldest: kicksLast(function (a, b) { return a.date - b.date; })
  };
  /** The sort orders a bucket list offers, in the order to show them. */
  RE.SORTS = [
    { id: 'action', label: 'Action date' },
    { id: 'newest', label: 'Newest' },
    { id: 'oldest', label: 'Oldest' }
  ];
  function sorter(by) {
    var fn = SORTERS[by || 'action'];
    if (!fn) throw new Error('reemail: no sort order ' + by + ' (use ' + Object.keys(SORTERS).join(', ') + ')');
    return fn;
  }
  /** A sorted copy of a list of threads. by: 'action' (default) | 'newest' | 'oldest'. */
  RE.sortThreads = function (threads, by) { return threads.slice().sort(sorter(by)); };

  /**
   * The quiet heading a thread falls under in a sorted list, so a long list reads in chunks.
   *   by 'action':           'Carried over' | 'Today' | 'Tomorrow' | 'This week' | 'Later' | 'No date'
   *   by 'newest' / 'oldest': 'Today' | 'Yesterday' | 'This week' | 'Earlier'
   *   kicked, in any order:  'Kicked to the bottom'
   * Print a heading only where it changes from the row above.
   */
  RE.fmt.group = function (thread, by) {
    sorter(by);
    if (thread.kickedAt) return 'Kicked to the bottom';
    if (!by || by === 'action') {
      if (!thread.due) return 'No date';
      var days = daysUntil(thread.due);
      return days < 0 ? 'Carried over' : days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : days < 7 ? 'This week' : 'Later';
    }
    var d = new Date(thread.date);
    var ago = Math.round((startOfToday() - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / DAY);
    return ago <= 0 ? 'Today' : ago === 1 ? 'Yesterday' : ago < 7 ? 'This week' : 'Earlier';
  };

  /** Threads in a bucket (in scope). by: 'action' (default) | 'newest' | 'oldest'. */
  RE.inBucket = function (bucketId, by) {
    return S.threads.filter(function (t) {
      return t.status === 'bucket' && t.bucketId === bucketId && inScope(t);
    }).sort(sorter(by));
  };

  /**
   * Bucketed threads in scope due within `days` from today (0 = today and overdue). by: as RE.inBucket. In Everything
   * they come one mail account at a time, in the accounts' order, each account's in that order.
   */
  RE.dueWithin = function (days, by) {
    var limit = addDays(days || 0), within = sorter(by);
    return S.threads.filter(function (t) {
      return t.status === 'bucket' && t.due && t.due <= limit && inScope(t);
    }).sort(function (a, b) {
      return acctOrder(a.accountId) - acctOrder(b.accountId) || within(a, b);
    });
  };

  RE.threadOrNull = function (id) { return S && id ? threadById(id) : null; };

  RE.thread = function (id) {
    var t = threadById(id);
    if (!t) throw new Error('reemail: no thread ' + id);
    return t;
  };

  /** One email by its message id, and the stored thread that holds it: { thread, message }. */
  RE.messageAt = function (id) {
    for (var i = 0; i < S.threads.length; i++) {
      var ms = S.threads[i].messages;
      for (var j = 0; j < ms.length; j++) if (ms[j].id === id) return { thread: S.threads[i], message: ms[j] };
    }
    throw new Error('reemail: no message ' + id);
  };

  /** Fetch one thread from the server (e.g. a Done email linked from a to-do) and store it in state. */
  RE.loadThread = function (id) {
    return api('GET', '/api/threads/' + encodeURIComponent(id)).then(function (t) {
      if (!S) return t;
      upsertThread(t);
      replay();
      emitSoon();
      return RE.thread(t.id);
    });
  };

  /**
   * Search across all mail (new, filed, done, binned, spam). Returned threads are remembered in state so
   * every action and local update works on them. accountId is optional ('all' or omitted = every account).
   */
  RE.search = function (query, accountId) {
    var qs = 'q=' + encodeURIComponent(query);
    if (accountId && accountId !== 'all') qs += '&accountId=' + encodeURIComponent(accountId);
    return api('GET', '/api/search?' + qs).then(function (res) {
      var list = (res && res.threads) || [];
      if (!S) return list;
      list.forEach(upsertThread);
      replay();
      return list.map(function (t) { return RE.thread(t.id); });
    });
  };

  /**
   * Older mail on the mail servers: emails in each account's Sent, Archive or All Mail folder that reemail does not
   * hold, newest first. Resolves { found, notConnected }: found are FoundView rows ({ ref, accountId, subject, from,
   * date, where }), not threads, and are not kept in state; notConnected lists the addresses of accounts not searched.
   */
  RE.searchServer = function (query, accountId) {
    var qs = 'q=' + encodeURIComponent(query);
    if (accountId && accountId !== 'all') qs += '&accountId=' + encodeURIComponent(accountId);
    return api('GET', '/api/search/server?' + qs);
  };

  /** One email found on a mail server, read from there and not stored: { ref, accountId, subject, where, message }. */
  RE.openFound = function (ref) {
    return api('GET', '/api/found/' + encodeURIComponent(ref));
  };

  /**
   * Keeps an email found on a mail server so it can be replied to or forwarded: the server stores it (in its
   * conversation, or filed as Done) and the thread is remembered in state. Resolves with the thread.
   */
  RE.keepFound = function (ref) {
    return api('POST', '/api/found/' + encodeURIComponent(ref) + '/keep').then(function (t) {
      if (!S) return t;
      upsertThread(t);
      replay();
      emitSoon();
      return RE.thread(t.id);
    });
  };

  /**
   * Check spam for one mail account, newest first. Returns { junkPath, threads }; junkPath is null when the
   * mail server has no spam folder. Returned threads are remembered in state so notSpam and undo work on them.
   */
  RE.spam = function (accountId) {
    return api('GET', '/api/accounts/' + encodeURIComponent(accountId) + '/spam').then(function (res) {
      var list = res.threads;
      var junkPath = res.junkPath;
      if (!S) return { junkPath: junkPath, threads: list };
      list.forEach(upsertThread);
      replay();
      return {
        junkPath: junkPath,
        threads: list.map(function (t) { return RE.thread(t.id); })
      };
    });
  };

  /** Switchable folders of one mail account: [{ path, label, on }]. Rejects with 503 when not connected. */
  RE.folders = function (accountId) {
    return api('GET', '/api/accounts/' + encodeURIComponent(accountId) + '/folders').then(function (res) {
      return res.folders;
    });
  };

  /** Switch one folder of a mail account on or off. Returns the updated folder list. */
  RE.setFolder = function (accountId, path, on) {
    return api('PUT', '/api/accounts/' + encodeURIComponent(accountId) + '/folders', { path: path, on: !!on }).then(function (res) {
      return res.folders;
    });
  };

  /** Known people for autocomplete in compose/reply/forward. */
  RE.contacts = function () {
    return api('GET', '/api/contacts').then(function (res) {
      return (res && res.contacts) || [];
    });
  };

  /** Default reply and reply-all recipients for a thread. */
  RE.recipients = function (threadId) {
    return api('GET', '/api/threads/' + encodeURIComponent(threadId) + '/recipients');
  };

  /** Things you are still waiting on (in scope), oldest first. */
  RE.waiting = function () {
    return S.waiting.filter(function (w) { return !w.threadId && inScope(w); });
  };

  /**
   * Waited-on mail that has arrived and not been acknowledged: [{ wait, thread }]. Put these FRONT AND CENTRE.
   * The server sends the thread with the arrival; one that is not here yet (the events can cross) is
   * fetched, and shows as soon as it lands.
   */
  RE.arrived = function () {
    return S.waiting.filter(function (w) { return w.threadId && !w.acked && inScope(w); })
      .filter(function (w) {
        if (threadById(w.threadId)) return true;
        fetchThread(w.threadId);
        return false;
      })
      .map(function (w) { return { wait: w, thread: RE.thread(w.threadId) }; });
  };

  function fetchThread(id) {
    if (fetchingThreads[id]) return;
    fetchingThreads[id] = true;
    api('GET', '/api/threads/' + encodeURIComponent(id)).then(function (t) {
      delete fetchingThreads[id];
      if (!S) return;
      if (!threadById(id)) upsertThread(t);
      emitSoon();
    }, function (err) {
      delete fetchingThreads[id];
      failed(err);
    });
  }

  // ── to-dos (belong to the person, not to one account) ──
  function byTodoDue(a, b) {
    if (a.due && b.due) return a.due < b.due ? -1 : a.due > b.due ? 1 : a.createdAt - b.createdAt;
    if (a.due) return -1;
    if (b.due) return 1;
    return a.createdAt - b.createdAt;
  }
  RE.todos = function () { return S.todos.slice().sort(byTodoDue); };
  RE.todoOrNull = function (id) {
    if (!S || !id) return null;
    for (var i = 0; i < S.todos.length; i++) if (S.todos[i].id === id) return S.todos[i];
    return null;
  };
  RE.todo = function (id) {
    var x = RE.todoOrNull(id);
    if (!x) throw new Error('reemail: no todo ' + id);
    return x;
  };
  RE.todoCounts = function () {
    var today = RE.today();
    var c = { total: S.todos.length, dueToday: 0, overdue: 0 };
    S.todos.forEach(function (x) {
      if (!x.due) return;
      if (x.due < today) c.overdue++;
      else if (x.due === today) c.dueToday++;
    });
    return c;
  };
  RE.fmt.todoGroup = function (todo) {
    if (!todo.due) return 'No date';
    var days = daysUntil(todo.due);
    return days < 0 ? 'Carried over' : days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : days < 7 ? 'This week' : 'Later';
  };

  /** { untriaged, dueToday, overdue, arrived, waiting } for the scope. */
  RE.summary = function () {
    var today = RE.today();
    var s = { untriaged: 0, dueToday: 0, overdue: 0, arrived: RE.arrived().length, waiting: RE.waiting().length };
    S.threads.forEach(function (t) {
      if (!inScope(t)) return;
      if (isNew(t)) s.untriaged++;
      if (t.status === 'bucket' && t.due) {
        if (t.due < today) s.overdue++;
        else if (t.due === today) s.dueToday++;
      }
    });
    return s;
  };

  // ───────────────────────── sending what changed ─────────────────────────

  function historyInflight() {
    return pending.some(function (p) { return p.kind === 'undo' || p.kind === 'redo'; });
  }

  function pump() {
    if (inflight || !pending.length) return;
    var p = pending[0];
    inflight = true;
    p.send().then(function (res) {
      if (pending[0] !== p) return;   // the session ended, or a failure cleared the line, meanwhile
      pending.shift();
      inflight = false;
      p.done(res);
      pump();
    }, function (err) {
      if (pending[0] !== p) return;
      // Nothing left to undo/redo on the server (e.g. another device cleared the stack): resync quietly.
      if ((p.kind === 'undo' || p.kind === 'redo') && err.status === 409) {
        pending.shift();
        inflight = false;
        load();
        pump();
        return;
      }
      pending = [];
      inflight = false;
      failed(err);
    });
  }

  /** A request failed: say so plainly, then take the server's state again (what was applied here may be wrong). */
  function failed(err) {
    if (!S) return;   // the session ended: the sign-in screen says so
    if (err.status === 0) return;   // the top line says the connection is lost; reconnecting loads the state again
    emit({ type: 'error', message: err.message });
    load();
  }

  function newId() { return crypto.randomUUID(); }

  function takePlace(explicit) {
    var p = explicit !== undefined ? explicit : nextPlace;
    nextPlace = null;
    if (p === null || p === undefined) p = placeProvider ? placeProvider() : { screen: 'home' };
    if (!p || typeof p !== 'object') p = { screen: 'home' };
    try {
      var s = JSON.stringify(p);
      if (s.length > 960) return { screen: String(p.screen || 'home') };
      return JSON.parse(s);
    } catch (_) {
      return { screen: 'home' };
    }
  }

  /**
   * One undoable step. local() changes the in-memory state the way the server will; it looks threads up
   * by id each time, because it runs again on top of every server update until the server answers.
   */
  function act(label, actions, local, placeDecorate) {
    local();
    if (batch) {
      batch.actions.push.apply(batch.actions, actions);
      batch.locals.push(local);
      if (placeDecorate) placeDecorate(batch.place);
      return;
    }
    var place = takePlace();
    if (placeDecorate) placeDecorate(place);
    send(label, actions, [local], place);
    emit({ type: 'change', label: label });
  }

  function send(label, actions, locals, place) {
    label = String(label || '').trim().slice(0, LABEL_MAX) || 'Change';
    S.undoLabel = label;
    S.redoLabel = null;
    pending.push({
      kind: 'action',
      label: label,
      locals: locals,
      send: function () { return api('POST', '/api/actions', { label: label, place: place, actions: actions }); },
      done: function (res) { applyEvents(res.events); emit({ type: 'change', label: null }); }
    });
    pump();
  }

  function bucketName(id) {
    var b = S.buckets.filter(function (x) { return x.id === id; })[0];
    if (!b) throw new Error('reemail: no bucket ' + id);
    return b.name;
  }
  function waitById(id) {
    var w = S.waiting.filter(function (x) { return x.id === id; })[0];
    if (!w) throw new Error('reemail: no wait ' + id);
    return w;
  }
  /** "Re: Fwd: Invoice 42" -> "Invoice 42", as the server does. */
  function stripReplyPrefixes(subject) {
    return String(subject || '').replace(/^(?:\s*(?:re|fwd?|fw)\s*:\s*)+/i, '').trim();
  }
  function shortText(s, max) {
    s = String(s || '').replace(/\s+/g, ' ').trim();
    if (s.length > max) return s.slice(0, max - 1).trim() + '…';
    return s;
  }
  /** Short human identifier for a thread in an undo/redo label: subject, else sender name or address. */
  function threadTag(t) {
    var s = t && t.subject ? shortText(t.subject, 52) : '';
    if (s) return s;
    var who = t && t.from ? (String(t.from.name || '').trim() || String(t.from.email || '').trim()) : '';
    return who ? shortText(who, 52) : 'email';
  }
  function dueWord(due) {
    var d = RE.fmt.due(due);
    if (d.days < -1) {
      var p = parseYmd(due);
      return WEEKDAYS[p.getDay()] + ' ' + p.getDate() + ' ' + MONTHS[p.getMonth()];
    }
    return d.days >= 2 ? d.label : d.label.toLowerCase();
  }

  // ───────────────────────── actions ─────────────────────────

  /** Which account this device shows. A setting of this device: never sent to the server. */
  RE.setAccount = function (id, silent) {
    if (id !== 'all' && !S.accounts.some(function (a) { return a.id === id; })) throw new Error('reemail: no account ' + id);
    S.activeAccountId = id;
    store.set(SCOPE_KEY, id);
    if (!silent) emit({ type: 'account' });
  };

  /** File a thread into a bucket, with an optional due date ('YYYY-MM-DD' or null). */
  RE.triage = function (threadId, bucketId, due) {
    var t = RE.thread(threadId);
    var label = 'Moved ' + threadTag(t) + ' to ' + bucketName(bucketId);
    return act(label, [{ type: 'triage', threadId: threadId, bucketId: bucketId, due: due || null }], function () {
      var cur = RE.thread(threadId);
      cur.status = 'bucket'; cur.bucketId = bucketId; cur.due = due || null; cur.unread = false; cur.kickedAt = null;
    });
  };

  RE.setDue = function (threadId, due) {
    var t = RE.thread(threadId);
    var label = due
      ? 'Due ' + dueWord(due) + ': ' + threadTag(t)
      : 'Removed due date: ' + threadTag(t);
    return act(label, [{ type: 'setDue', threadId: threadId, due: due || null }], function () {
      var cur = RE.thread(threadId);
      cur.due = due || null; cur.kickedAt = null;
    });
  };

  /** Finished with it: out of the inbox or bucket, nothing more to do. */
  RE.done = function (threadId) {
    var t = RE.thread(threadId);
    return act('Done: ' + threadTag(t), [{ type: 'done', threadId: threadId }], function () {
      var cur = RE.thread(threadId);
      cur.status = 'done'; cur.due = null; cur.unread = false; cur.kickedAt = null;
    });
  };

  RE.trash = function (threadId) {
    var t = RE.thread(threadId);
    return act('Binned: ' + threadTag(t), [{ type: 'trash', threadId: threadId }], function () {
      var cur = RE.thread(threadId);
      cur.status = 'trash'; cur.due = null; cur.unread = false; cur.kickedAt = null;
    });
  };

  /** Out of spam to new mail; the email moves from Junk to INBOX on the mail server. */
  RE.notSpam = function (threadId) {
    var t = RE.thread(threadId);
    return act('Not spam: ' + threadTag(t), [{ type: 'notSpam', threadId: threadId }], function () {
      var cur = RE.thread(threadId);
      cur.status = 'inbox';
    });
  };

  /** Back to untriaged. */
  RE.untriage = function (threadId) {
    var t = RE.thread(threadId);
    return act('Back to new: ' + threadTag(t), [{ type: 'untriage', threadId: threadId }], function () {
      var cur = RE.thread(threadId);
      cur.status = 'inbox'; cur.bucketId = null; cur.due = null; cur.kickedAt = null;
    });
  };

  /** To the bottom of its list until it is opened, dated or moved. */
  RE.kick = function (threadId) {
    var t = RE.thread(threadId);
    var at = Date.now();
    return act('Kicked: ' + threadTag(t), [{ type: 'kick', threadId: threadId }], function () {
      RE.thread(threadId).kickedAt = at;
    });
  };

  /** Opening a thread marks it read and lifts a kick. Not undoable: it is not a decision. */
  RE.open = function (threadId) {
    RE.thread(threadId);
    function local() { var t = RE.thread(threadId); t.unread = false; t.kickedAt = null; }
    local();
    pending.push({
      kind: 'open',
      label: null,
      locals: [local],
      send: function () { return api('POST', '/api/threads/' + encodeURIComponent(threadId) + '/open'); },
      done: function (res) { applyEvents(res.events); emit({ type: 'change', label: null }); }
    });
    pump();
    emit({ type: 'change', label: null });
  };

  /** The browser's time zone: a reply or forward writes the quoted email's date in it, as Gmail does. */
  function timeZone() {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  }

  /** Turn plain text from Ink's plain reply/compose sheet into Gmail's div-per-line HTML. */
  RE.plainToHtml = function (text) {
    var s = String(text || '').replace(/\r\n?/g, '\n').replace(/[ \t\n]+$/, '');
    if (s === '') return '';
    var lines = s.split('\n');
    function enc(line) {
      if (line === '') return '<br>';
      return RE.esc(line).replace(/ {2}/g, ' &nbsp;').replace(/^ /, '&nbsp;');
    }
    return enc(lines[0]) + lines.slice(1).map(function (l) { return '<div>' + enc(l) + '</div>'; }).join('');
  };

  /**
   * Send a reply for real: { html, to, cc, attachments }. Resolves with the sent MessageView;
   * rejects with the server's reason (ApiError), and nothing is changed here then. Not undoable.
   */
  RE.reply = function (threadId, opts) {
    RE.thread(threadId);
    var body = { html: opts.html, to: opts.to || [], cc: opts.cc || [], attachments: opts.attachments || [], timeZone: timeZone() };
    return api('POST', '/api/threads/' + encodeURIComponent(threadId) + '/reply', body).then(function (message) {
      if (!S) return message;
      var t = threadById(threadId);
      if (t) {
        if (!t.messages.some(function (m) { return m.id === message.id; })) t.messages = t.messages.concat([message]);
        t.unread = false;
      }
      emitSoon();
      return message;
    });
  };

  /** Forward the latest email from someone else in the thread (or your own, when there is none): { html, to, cc, attachments }. */
  RE.forward = function (threadId, opts) {
    RE.thread(threadId);
    var body = { html: opts.html || '', to: opts.to || [], cc: opts.cc || [], attachments: opts.attachments || [], timeZone: timeZone() };
    return api('POST', '/api/threads/' + encodeURIComponent(threadId) + '/forward', body).then(function (message) {
      if (!S) return message;
      var t = threadById(threadId);
      if (t && !t.messages.some(function (m) { return m.id === message.id; })) {
        t.messages = t.messages.concat([message]);
      }
      emitSoon();
      return message;
    });
  };

  /** Send a new email: { accountId, to, cc, subject, html, attachments }. Resolves with { threadId, message }. */
  RE.compose = function (opts) {
    var body = {
      accountId: opts.accountId,
      to: opts.to || [],
      cc: opts.cc || [],
      subject: opts.subject || '',
      html: opts.html || '',
      attachments: opts.attachments || []
    };
    return api('POST', '/api/compose', body);
  };

  /**
   * Start waiting on mail from someone. { who, email?, note?, accountId? }
   * `who` is free text (a name, an address or a company). Returns the wait.
   */
  RE.addWaiting = function (w) {
    if (!w || !w.who || !String(w.who).trim()) throw new Error('reemail: addWaiting needs { who }');
    var accountId = w.accountId || (S.activeAccountId === 'all' ? S.accounts[0].id : S.activeAccountId);
    var wait = {
      id: newId(), accountId: accountId, who: String(w.who).trim(), email: w.email ? String(w.email).trim() : null,
      note: w.note ? String(w.note).trim() : '', createdAt: Date.now(), threadId: null, arrivedAt: null, acked: false
    };
    act('Waiting on ' + shortText(wait.who, 52), [{ type: 'addWaiting', id: wait.id, accountId: accountId, who: wait.who, email: wait.email, note: wait.note }], function () {
      if (!S.waiting.some(function (x) { return x.id === wait.id; })) S.waiting.push(Object.assign({}, wait));
    }, function (p) { if (!p.waitId) p.waitId = wait.id; });
    return wait;
  };

  /** Wait for a reply on a thread you are looking at (from its sender). */
  RE.waitOnThread = function (threadId) {
    var t = RE.thread(threadId);
    var who = (t.from && (String(t.from.name || '').trim() || String(t.from.email || '').trim())) || 'Unknown sender';
    var wait = {
      id: newId(), accountId: t.accountId, who: who, email: (t.from && t.from.email) || null,
      note: stripReplyPrefixes(t.subject), createdAt: Date.now(), threadId: null, arrivedAt: null, acked: false
    };
    act('Waiting on ' + shortText(wait.who, 52), [{ type: 'waitOnThread', id: wait.id, threadId: threadId }], function () {
      if (!S.waiting.some(function (x) { return x.id === wait.id; })) S.waiting.push(Object.assign({}, wait));
    }, function (p) { if (!p.waitId) p.waitId = wait.id; });
    return wait;
  };

  RE.removeWaiting = function (waitId) {
    var w = waitById(waitId);
    return act('Stopped waiting on ' + shortText(w.who, 52), [{ type: 'removeWaiting', waitId: waitId }], function () {
      S.waiting = S.waiting.filter(function (x) { return x.id !== waitId; });
    });
  };

  /** The user has seen the arrival. The thread itself stays wherever it is (normally untriaged). */
  RE.ackArrival = function (waitId) {
    var w = waitById(waitId);
    return act('Got it: ' + shortText(w.who, 52), [{ type: 'ackArrival', waitId: waitId }], function () {
      var cur = S.waiting.filter(function (x) { return x.id === waitId; })[0];
      if (cur) cur.acked = true;   // the server's list leaves acknowledged waits out
    });
  };

  RE.addBucket = function (name, accountId) {
    name = String(name).trim();
    if (!name) throw new Error('reemail: a bucket needs a name');
    var aid = accountId || (S.activeAccountId !== 'all' ? S.activeAccountId : (S.accounts[0] ? S.accounts[0].id : null));
    var siblings = S.buckets.filter(function (x) { return x.accountId === aid; });
    // Its hue is the server's to pick (from every bucket's, in every account): null until the answer comes back.
    // One made while viewing Everything goes on the Everything home page, in the same step, so it shows where it was made.
    var onHome = S.activeAccountId === 'all';
    var b = { id: newId(), accountId: aid, name: name, position: siblings.length, hue: null, onEverythingHome: onHome };
    var actions = [{ type: 'addBucket', id: b.id, accountId: aid, name: name }];
    if (onHome) actions.push({ type: 'setOnEverythingHome', bucketId: b.id, on: true });
    act('New bucket: ' + name, actions, function () {
      if (!S.buckets.some(function (x) { return x.id === b.id; })) S.buckets.push(Object.assign({}, b));
    }, function (p) { if (!p.bucketId) p.bucketId = b.id; if (aid && !p.accountId) p.accountId = aid; });
    return b;
  };

  RE.renameBucket = function (bucketId, name) {
    var oldName = bucketName(bucketId);
    name = String(name).trim();
    return act('Renamed ' + oldName + ' to ' + name, [{ type: 'renameBucket', bucketId: bucketId, name: name }], function () {
      var b = S.buckets.filter(function (x) { return x.id === bucketId; })[0];
      if (b) b.name = name;
    });
  };

  /** Put a bucket on the Everything home page, or take it off. */
  RE.setOnEverythingHome = function (bucketId, on) {
    var name = bucketName(bucketId);
    var label = on ? 'Put ' + name + ' on the Everything home page' : 'Took ' + name + ' off the Everything home page';
    return act(label, [{ type: 'setOnEverythingHome', bucketId: bucketId, on: on }], function () {
      var b = S.buckets.filter(function (x) { return x.id === bucketId; })[0];
      if (b) b.onEverythingHome = on;
    });
  };

  RE.deleteBucket = function (bucketId) {
    var name = bucketName(bucketId);
    return act('Deleted bucket ' + name, [{ type: 'deleteBucket', bucketId: bucketId }], function () {
      S.buckets = S.buckets.filter(function (b) { return b.id !== bucketId; });
      S.threads.forEach(function (t) {
        if (t.status === 'bucket' && t.bucketId === bucketId) {
          t.status = 'inbox'; t.bucketId = null; t.due = null; t.kickedAt = null;
        }
      });
    });
  };

  RE.moveBucket = function (bucketId, position) {
    var name = bucketName(bucketId);
    return act('Moved bucket ' + name, [{ type: 'moveBucket', bucketId: bucketId, position: position }], function () {
      var target = S.buckets.filter(function (x) { return x.id === bucketId; })[0];
      if (!target) return;
      var aid = target.accountId;
      var same = S.buckets.filter(function (x) { return x.accountId === aid; }).sort(function (a, b) { return a.position - b.position; });
      var others = S.buckets.filter(function (x) { return x.accountId !== aid; });
      var from = -1;
      for (var i = 0; i < same.length; i++) if (same[i].id === bucketId) { from = i; break; }
      if (from === -1) return;
      var to = Math.max(0, Math.min(same.length - 1, position));
      var moved = same.splice(from, 1)[0];
      same.splice(to, 0, moved);
      same.forEach(function (b, k) { b.position = k; });
      S.buckets = others.concat(same);
    });
  };

  RE.addTodo = function (text, due, threadId) {
    text = String(text || '').trim().slice(0, 500);
    if (!text) throw new Error('reemail: a to-do needs text');
    var t = threadId ? threadById(threadId) : null;
    var todo = {
      id: newId(),
      text: text,
      due: due || null,
      createdAt: Date.now(),
      threadId: threadId || null,
      accountId: t ? t.accountId : null
    };
    act('Added to-do: ' + shortText(text, 52), [{ type: 'addTodo', id: todo.id, text: todo.text, due: todo.due, threadId: todo.threadId }], function () {
      if (!S.todos.some(function (x) { return x.id === todo.id; })) S.todos.push(Object.assign({}, todo));
    }, function (p) { if (!p.todoId) p.todoId = todo.id; });
    return todo;
  };

  RE.editTodo = function (todoId, text) {
    RE.todo(todoId);
    text = String(text || '').trim().slice(0, 500);
    if (!text) throw new Error('reemail: a to-do needs text');
    return act('Edited to-do: ' + shortText(text, 52), [{ type: 'editTodo', todoId: todoId, text: text }], function () {
      var x = RE.todoOrNull(todoId);
      if (x) x.text = text;
    });
  };

  RE.setTodoDue = function (todoId, due) {
    var x = RE.todo(todoId);
    var label = due
      ? 'Due ' + dueWord(due) + ': ' + shortText(x.text, 52)
      : 'Removed due date: ' + shortText(x.text, 52);
    return act(label, [{ type: 'setTodoDue', todoId: todoId, due: due || null }], function () {
      var cur = RE.todoOrNull(todoId);
      if (cur) cur.due = due || null;
    });
  };

  RE.completeTodo = function (todoId) {
    var x = RE.todo(todoId);
    return act('Ticked off: ' + shortText(x.text, 52), [{ type: 'completeTodo', todoId: todoId }], function () {
      S.todos = S.todos.filter(function (item) { return item.id !== todoId; });
    });
  };

  RE.deleteTodo = function (todoId) {
    var x = RE.todo(todoId);
    return act('Deleted to-do: ' + shortText(x.text, 52), [{ type: 'deleteTodo', todoId: todoId }], function () {
      S.todos = S.todos.filter(function (item) { return item.id !== todoId; });
    });
  };

  /** Undo and redo work across devices: the labels and places come from the server, through the same queue. */
  RE.canUndo = function () { return S !== null && !historyInflight() && S.undoLabel !== null; };
  RE.undoLabel = function () { return S ? S.undoLabel : null; };
  RE.canRedo = function () { return S !== null && !historyInflight() && S.redoLabel !== null; };
  RE.redoLabel = function () { return S ? S.redoLabel : null; };

  RE.undo = function () {
    if (!RE.canUndo()) return null;
    var expected = S.undoLabel;
    pending.push({
      kind: 'undo',
      label: null,
      locals: null,
      send: function () { return api('POST', '/api/undo'); },
      done: function (res) {
        applyEvents(res.events);
        emit({ type: 'undo', label: res.undone, place: res.place || null, events: res.events || [] });
      }
    });
    pump();
    emit({ type: 'change', label: null });
    return expected;
  };

  RE.redo = function () {
    if (!RE.canRedo()) return null;
    var expected = S.redoLabel;
    pending.push({
      kind: 'redo',
      label: null,
      locals: null,
      send: function () { return api('POST', '/api/redo'); },
      done: function (res) {
        applyEvents(res.events);
        emit({ type: 'redo', label: res.redone, place: res.place || null, events: res.events || [] });
      }
    });
    pump();
    emit({ type: 'change', label: null });
    return expected;
  };

  // ───────────────────────── several actions as one step ─────────────────────────

  /**
   * Run several actions as ONE undo step, one request and one change event:
   *   RE.batch('Waiting on Jules', function () { RE.waitOnThread(id); RE.done(id); });
   * Returns whatever fn returns. Batches do not nest.
   */
  RE.batch = function (label, fn, explicitPlace) {
    if (batch) throw new Error('reemail: RE.batch cannot be nested');
    batch = { actions: [], locals: [], place: takePlace(explicitPlace) };
    var result, b;
    try {
      result = fn();
    } catch (err) {
      batch = null;
      load();   // part of it may have been applied here: take the server's state again
      throw err;
    }
    b = batch;
    batch = null;
    if (b.actions.length) send(label, b.actions, b.locals, b.place);
    emit({ type: 'change', label: label });
    return result;
  };
})();
