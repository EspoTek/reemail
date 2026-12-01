/* reemail mockup core: data, actions and helpers shared by every mockup. No UI lives here.
 *
 * Load order in a mockup page (classic scripts, so it works from file://):
 *   <script src="../shared/seed.sample.js"></script>
 *   <script src="../shared/seed.local.js"></script>   (optional, gitignored real mail)
 *   <script src="../shared/core.js"></script>
 *   <script src="../shared/demo.js"></script>
 *   <script> RE.init({ mockup: 'focus' }); ... </script>
 *
 * Everything hangs off window.RE. Selectors respect the active account ("scope");
 * pass the id 'all' to RE.setAccount for the unified view.
 */
(function () {
  'use strict';

  var RE = (window.RE = {});
  var DAY = 86400000;
  var BUCKET_HUES = [262, 24, 152, 212, 48, 330, 188, 96];
  var ACCOUNT_HUES = [18, 205, 142, 280, 48];
  var UNDO_LIMIT = 40;

  // Browser storage is not always there: private windows and sandboxed viewers block it, and
  // reading it then throws. Probe once; without it the mockup keeps its state in memory and
  // simply starts fresh on reload.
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
  /** Storage for a mockup's own small preferences: RE.store.get / set / remove. Safe when storage is blocked. */
  RE.store = store;

  var S = null;        // live state
  var SEED = null;     // the seed the state was built from
  var NS = '';         // storage key for this mockup's saved state
  var listeners = [];
  var undoStack = [];  // [{ label, overlay }]
  var batching = false; // true while RE.batch is running
  var uid = 0;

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
    },
    /** When a snooze ends, as words that follow "until": "5pm" (today), "tomorrow", "Friday", "8 Dec". */
    wake: function (ms) {
      var d = new Date(ms);
      if (ymd(d) === addDays(0)) return clock(d);
      var due = RE.fmt.due(ymd(d));
      return due.days >= 2 ? due.label : due.label.toLowerCase();
    },
    /**
     * Quick snooze choices. Each: { key, label, sub, at } where `at` is a time in ms for RE.snooze.
     * Two to four entries depending on the time and the weekday ("Later today" goes away in the evening).
     */
    snoozeChoices: function () {
      var now = new Date();
      var dow = now.getDay();
      var out = [];
      var later = new Date(now);
      later.setHours(now.getHours() + 3, 0, 0, 0);
      if (ymd(later) === ymd(now) && later.getHours() <= 21) {
        out.push({ key: 'later', label: 'Later today', sub: clock(later), at: later.getTime() });
      }
      out.push(morning('tomorrow', 'Tomorrow', 1));
      var toSat = 6 - dow;
      if (toSat >= 2) out.push(morning('weekend', 'This weekend', toSat));
      var toMon = ((8 - dow) % 7) || 7;
      if (toMon >= 2) out.push(morning('monday', 'Next week', toMon));
      return out;
      function morning(key, label, days) {
        var d = parseYmd(addDays(days));
        d.setHours(8, 0, 0, 0);
        return { key: key, label: label, sub: WEEKDAYS[d.getDay()] + ' ' + d.getDate() + ' ' + MONTHS[d.getMonth()], at: d.getTime() };
      }
    }
  };

  var SMALL_WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
    'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
  var TENS_WORDS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
  /** "5pm", "5:30pm" */
  function clock(d) {
    var h = d.getHours(), m = d.getMinutes();
    return (h % 12 || 12) + (m ? ':' + pad(m) : '') + (h < 12 ? 'am' : 'pm');
  }

  /**
   * A date someone typed -> 'YYYY-MM-DD', or null when it is not understood (callers say so and ask again).
   * Understands: today, tonight, tomorrow (tom, tmr), weekday names (fri, friday: the next one),
   * weekend, next week, +3 / 3d / in 3 days, 2w / in 2 weeks, 12 dec / dec 12, 12/12 (day/month), 2026-12-24.
   */
  RE.parseDate = function (text) {
    var s = String(text).trim().toLowerCase().replace(/^(by|on|due|until|till)\s+/, '').replace(/\s+/g, ' ');
    var now = startOfToday();
    var m;
    if (/^(today|tod|tonight|now)$/.test(s)) return addDays(0);
    if (/^(tomorrow|tom|tmr|tmrw)$/.test(s)) return addDays(1);
    if (/^(next week|nw)$/.test(s)) return addDays(((8 - now.getDay()) % 7) || 7);
    if (/^(the |this )?weekend$/.test(s)) return addDays(((6 - now.getDay()) + 7) % 7 || 7);
    if ((m = /^(?:next |this )?(sun|mon|tue|wed|thu|fri|sat)[a-z]*$/.exec(s))) {
      var name = m[0].replace(/^(next|this) /, '');
      var target = -1;
      WEEKDAYS_LONG.forEach(function (w, i) { if (w.toLowerCase().indexOf(name) === 0) target = i; });
      if (target === -1) return null; // "sunny", "frisbee"
      return addDays(((target - now.getDay()) + 7) % 7 || 7);
    }
    if ((m = /^(?:\+|in )?(\d{1,3}) ?(d|day|days)?$/.exec(s)) && (s[0] === '+' || s.indexOf('in ') === 0 || m[2])) return addDays(+m[1]);
    if ((m = /^(?:\+|in )?(\d{1,2}) ?(w|wk|week|weeks)$/.exec(s))) return addDays(+m[1] * 7);
    if ((m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s))) return realDate(+m[1], +m[2] - 1, +m[3]);
    var day = null, month = null;
    if ((m = /^(\d{1,2})(?:st|nd|rd|th)? ([a-z]{3,9})$/.exec(s))) { day = +m[1]; month = monthIndex(m[2]); }
    else if ((m = /^([a-z]{3,9}) (\d{1,2})(?:st|nd|rd|th)?$/.exec(s))) { day = +m[2]; month = monthIndex(m[1]); }
    else if ((m = /^(\d{1,2})\/(\d{1,2})$/.exec(s))) { day = +m[1]; month = +m[2] - 1; }
    if (day === null || month === null || month < 0 || month > 11) return null;
    // A day and month with no year means the next time that date comes round.
    var thisYear = realDate(now.getFullYear(), month, day);
    if (thisYear === null) return null;
    return thisYear >= addDays(0) ? thisYear : realDate(now.getFullYear() + 1, month, day);

    function monthIndex(word) {
      var found = null;
      MONTHS.forEach(function (name, i) { if (word.indexOf(name.toLowerCase()) === 0 && found === null) found = i; });
      return found;
    }
    /** null for dates that do not exist (31 Feb). */
    function realDate(y, mo, d) {
      var date = new Date(y, mo, d);
      return date.getFullYear() === y && date.getMonth() === mo && date.getDate() === d ? ymd(date) : null;
    }
  };

  // ───────────────────────── html helpers ─────────────────────────

  RE.esc = function (s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };
  /** Plain-text email body -> escaped HTML paragraphs. */
  RE.bodyHtml = function (text) {
    return String(text).split(/\n{2,}/).map(function (p) {
      return '<p>' + RE.esc(p).replace(/\n/g, '<br>') + '</p>';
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
   * 'ArrowLeft', ' ', and with modifiers 'mod+k', 'shift+A'. Typing in a field is ignored
   * (except Escape). Return true from the handler to preventDefault. Returns an unbind function.
   */
  RE.keys = function (handler) {
    function onKey(e) {
      var t = e.target;
      var typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
      if (typing && e.key !== 'Escape') return;
      var key = e.key;
      // A modifier going down on its own is not a keystroke.
      if (key === 'Shift' || key === 'Meta' || key === 'Control' || key === 'Alt' || key === 'CapsLock') return;
      if (e.metaKey || e.ctrlKey) key = 'mod+' + key.toLowerCase();
      else if (e.altKey) key = 'alt+' + key.toLowerCase();
      if (handler(key, e) === true) e.preventDefault();
    }
    document.addEventListener('keydown', onKey);
    return function () { document.removeEventListener('keydown', onKey); };
  };

  // ───────────────────────── build state from a seed ─────────────────────────

  function availableSeeds() {
    return { sample: window.REEMAIL_SEED_SAMPLE || null, local: window.REEMAIL_SEED_LOCAL || null };
  }

  function chooseSeed() {
    var seeds = availableSeeds();
    if (!seeds.sample) throw new Error('reemail: seed.sample.js must be loaded before core.js');
    var q = new URLSearchParams(location.search).get('seed');
    var pref = q || store.get('reemail:seedPref');
    if (pref === 'sample') return seeds.sample;
    if (pref === 'local' && seeds.local) return seeds.local;
    return seeds.local || seeds.sample;
  }

  function buildFromSeed(seed) {
    var now = Date.now();
    var accounts = seed.accounts.map(function (a, i) {
      // Real accounts are labelled by their address; give those a compact form too.
      var isAddress = a.label.indexOf('@') !== -1;
      var local = a.email.split('@')[0], domain = a.email.split('@')[1].split('.')[0];
      return {
        id: a.id, email: a.email, name: a.name, label: a.label,
        short: isAddress ? local + '@' + domain : a.label,
        hue: ACCOUNT_HUES[i % ACCOUNT_HUES.length],
        initials: isAddress ? local[0].toUpperCase() : RE.fmt.initials(a.label)
      };
    });
    var buckets = seed.buckets.map(function (b, i) {
      return { id: b.id, name: b.name, hue: BUCKET_HUES[i % BUCKET_HUES.length] };
    });
    var threads = seed.threads.map(function (t) {
      var date = t.date !== undefined ? t.date : now - t.ago * 60000;
      return {
        id: t.id, accountId: t.accountId, subject: t.subject, from: t.from, date: date,
        snippet: t.snippet, attachments: t.attachments,
        messages: t.messages.map(function (m) {
          return {
            id: m.id, from: m.from, to: m.to, mine: m.mine, body: m.body, snippet: m.snippet,
            date: m.date !== undefined ? m.date : now - m.ago * 60000
          };
        }),
        // mutable triage state
        unread: t.unread,
        status: t.bucketId ? 'bucket' : 'inbox',   // 'inbox' | 'bucket' | 'done' | 'trash' | 'snoozed'
        bucketId: t.bucketId,
        due: t.dueIn === null ? null : addDays(t.dueIn),
        wake: null,        // ms: when a snoozed thread comes back
        returnedAt: null,  // ms: when it came back from a snooze (it sorts as newly arrived)
        pin: null          // order in which it was picked for today, or null
      };
    });
    var waiting = seed.waiting.map(function (w, i) {
      return {
        id: 'w' + i, accountId: w.accountId, who: w.who, email: w.email, note: w.note,
        createdAt: now - (i + 2) * DAY,
        threadId: w.arrivedThreadId, arrivedAt: w.arrivedThreadId ? now - 5 * 60000 : null, acked: false
      };
    });
    return {
      seedKind: seed.kind, accounts: accounts, buckets: buckets, threads: threads, waiting: waiting,
      activeAccountId: accounts[0].id
    };
  }

  // ───────────────────────── persistence (overlay only: bodies stay in the seed) ─────────────────────────

  function overlay() {
    var meta = {};
    var extra = [];
    var sent = {};
    S.threads.forEach(function (t) {
      meta[t.id] = [t.status, t.bucketId, t.due, t.unread, t.wake, t.returnedAt, t.pin];
      if (t.injected) extra.push(t);
      var mine = t.messages.filter(function (m) { return m.injected; });
      if (mine.length && !t.injected) sent[t.id] = mine;
    });
    return {
      v: 1, stamp: SEED.kind + ':' + SEED.generatedAt, activeAccountId: S.activeAccountId,
      buckets: S.buckets, waiting: S.waiting, meta: meta, extra: extra, sent: sent, uid: uid
    };
  }

  function applyOverlay(o) {
    var fresh = buildFromSeed(SEED);
    fresh.threads = o.extra.concat(fresh.threads);
    fresh.threads.forEach(function (t) {
      var m = o.meta[t.id];
      if (m) {
        t.status = m[0]; t.bucketId = m[1]; t.due = m[2]; t.unread = m[3];
        // State saved before snooze and "today" picks existed has four fields: nothing was snoozed or picked.
        var hasLater = m.length > 4;
        t.wake = hasLater ? m[4] : null; t.returnedAt = hasLater ? m[5] : null; t.pin = hasLater ? m[6] : null;
      }
      if (o.sent[t.id]) t.messages = t.messages.filter(function (x) { return !x.injected; }).concat(o.sent[t.id]);
    });
    fresh.buckets = o.buckets;
    fresh.waiting = o.waiting;
    fresh.activeAccountId = o.activeAccountId;
    uid = o.uid;
    S = fresh;
  }

  function save() {
    store.set(NS, JSON.stringify(overlay()));
  }

  function load() {
    var raw = store.get(NS);
    if (!raw) return false;
    var o = JSON.parse(raw);
    if (o.v !== 1 || o.stamp !== SEED.kind + ':' + SEED.generatedAt) return false; // new import: start clean
    applyOverlay(o);
    return true;
  }

  function emit(evt) {
    listeners.slice().forEach(function (fn) { fn(evt); });
  }

  /** Run a mutation: snapshot for undo, apply, persist, notify. */
  function act(label, fn) {
    if (batching) return fn(); // inside RE.batch: the batch takes the snapshot and notifies once
    var before = JSON.stringify(overlay());
    var result = fn();
    undoStack.push({ label: label, overlay: before });
    if (undoStack.length > UNDO_LIMIT) undoStack.shift();
    save();
    emit({ type: 'change', label: label });
    return result;
  }

  // ───────────────────────── lifecycle ─────────────────────────

  /**
   * RE.init({ mockup: 'focus', demoCorner: 'br' })
   * mockup: a short id; gives this mockup its own saved state.
   * demoCorner: where the little demo control sits: 'br' (default) | 'bl' | 'tr' | 'tl'.
   */
  RE.init = function (opts) {
    if (!opts || !opts.mockup) throw new Error('RE.init needs { mockup: "<id>" }');
    SEED = chooseSeed();
    NS = 'reemail:' + opts.mockup + ':' + SEED.kind;
    RE.mockup = opts.mockup;
    if (!load()) { S = buildFromSeed(SEED); uid = 0; }
    undoStack = [];
    if (wakeDue(Date.now())) save();
    if (RE.demo && RE.demo.mount) RE.demo.mount(opts.demoCorner || 'br');
    return RE;
  };

  /** Subscribe to changes. fn(evt), evt.type: 'change' | 'arrival' | 'account' | 'undo' | 'reset'. Returns unsubscribe. */
  RE.on = function (fn) {
    listeners.push(fn);
    return function () { listeners = listeners.filter(function (f) { return f !== fn; }); };
  };

  RE.seedKind = function () { return S.seedKind; };            // 'sample' | 'local'
  RE.hasLocalSeed = function () { return !!availableSeeds().local; };

  // ───────────────────────── selectors ─────────────────────────

  function inScope(x) { return S.activeAccountId === 'all' || x.accountId === S.activeAccountId; }
  function byNewest(a, b) { return (b.returnedAt || b.date) - (a.returnedAt || a.date); }
  function byDueThenNewest(a, b) {
    if (a.due && b.due) return a.due < b.due ? -1 : a.due > b.due ? 1 : b.date - a.date;
    if (a.due) return -1;
    if (b.due) return 1;
    return b.date - a.date;
  }
  function countsFor(accountId) {
    var today = RE.today();
    var c = { untriaged: 0, due: 0, arrived: 0 };
    S.threads.forEach(function (t) {
      if (accountId !== 'all' && t.accountId !== accountId) return;
      if (t.status === 'inbox') c.untriaged++;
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

  /** All accounts, each with { id, email, name, label, short, hue, initials, active, counts: { untriaged, due, arrived } }. */
  RE.accounts = function () {
    return S.accounts.map(function (a) {
      return Object.assign({}, a, { active: a.id === S.activeAccountId, counts: countsFor(a.id) });
    });
  };

  /** The active account; for the unified view a pseudo-account { id: 'all', label: 'Everything', ... }. */
  RE.account = function () {
    if (S.activeAccountId === 'all') return RE.allAccount();
    return RE.accounts().filter(function (a) { return a.active; })[0];
  };

  RE.allAccount = function () {
    return {
      id: 'all', email: '', name: S.accounts[0].name, label: 'Everything', short: 'Everything', hue: 0, initials: '∗',
      active: S.activeAccountId === 'all', counts: countsFor('all')
    };
  };

  RE.accountOf = function (threadOrWait) {
    var a = S.accounts.filter(function (x) { return x.id === threadOrWait.accountId; })[0];
    if (!a) throw new Error('reemail: no account ' + threadOrWait.accountId);
    return a;
  };

  /** Untriaged threads in scope. order: 'newest' (default) | 'oldest'. */
  RE.untriaged = function (order) {
    var list = S.threads.filter(function (t) { return t.status === 'inbox' && inScope(t); }).sort(byNewest);
    return order === 'oldest' ? list.reverse() : list;
  };

  /** Buckets with counts for the scope: { id, name, hue, count, dueToday, overdue, nextDue }. */
  RE.buckets = function () {
    var today = RE.today();
    return S.buckets.map(function (b) {
      var out = { id: b.id, name: b.name, hue: b.hue, count: 0, dueToday: 0, overdue: 0, nextDue: null };
      S.threads.forEach(function (t) {
        if (t.status !== 'bucket' || t.bucketId !== b.id || !inScope(t)) return;
        out.count++;
        if (t.due) {
          if (t.due < today) out.overdue++;
          else if (t.due === today) out.dueToday++;
          if (!out.nextDue || t.due < out.nextDue) out.nextDue = t.due;
        }
      });
      return out;
    });
  };

  RE.bucket = function (id) {
    var b = RE.buckets().filter(function (x) { return x.id === id; })[0];
    if (!b) throw new Error('reemail: no bucket ' + id);
    return b;
  };

  // ── sort orders for lists of filed mail ──
  // 'action': action (due) date, soonest first, carried-over first; undated after; ties newest received first.
  // 'newest' / 'oldest': by when it was received.
  var SORTERS = {
    action: byDueThenNewest,
    newest: function (a, b) { return b.date - a.date; },
    oldest: function (a, b) { return a.date - b.date; }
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
   * Print a heading only where it changes from the row above.
   */
  RE.fmt.group = function (thread, by) {
    sorter(by);
    if (!by || by === 'action') {
      if (!thread.due) return 'No date';
      var days = daysUntil(thread.due);
      return days < 0 ? 'Carried over' : days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : days < 7 ? 'This week' : 'Later';
    }
    var d = new Date(thread.date);
    var ago = Math.round((startOfToday() - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / DAY);
    return ago <= 0 ? 'Today' : ago === 1 ? 'Yesterday' : ago < 7 ? 'This week' : 'Earlier';
  };

  /** Threads in a bucket (in scope). by: 'action' (default: dated first, soonest first, then newest) | 'newest' | 'oldest'. */
  RE.inBucket = function (bucketId, by) {
    return S.threads.filter(function (t) {
      return t.status === 'bucket' && t.bucketId === bucketId && inScope(t);
    }).sort(sorter(by));
  };

  /** Bucketed threads in scope due within `days` from today (0 = today and overdue). by: as RE.inBucket, default 'action'. */
  RE.dueWithin = function (days, by) {
    var limit = addDays(days || 0);
    return S.threads.filter(function (t) {
      return t.status === 'bucket' && t.due && t.due <= limit && inScope(t);
    }).sort(sorter(by));
  };

  /** Every filed (bucketed) thread in scope, dated ones first. Slice it by t.due / t.bucketId as you like. */
  RE.filed = function () {
    return S.threads.filter(function (t) { return t.status === 'bucket' && inScope(t); }).sort(byDueThenNewest);
  };

  RE.thread = function (id) {
    var t = S.threads.filter(function (x) { return x.id === id; })[0];
    if (!t) throw new Error('reemail: no thread ' + id);
    return t;
  };

  /** Things you are still waiting on (in scope), oldest first. */
  RE.waiting = function () {
    return S.waiting.filter(function (w) { return !w.threadId && inScope(w); });
  };

  /** Waited-on mail that has arrived and not been acknowledged: [{ wait, thread }]. Put these FRONT AND CENTRE. */
  RE.arrived = function () {
    return S.waiting.filter(function (w) { return w.threadId && !w.acked && inScope(w); })
      .map(function (w) { return { wait: w, thread: RE.thread(w.threadId) }; });
  };

  /** { untriaged, dueToday, overdue, arrived, waiting } for the scope. */
  RE.summary = function () {
    var today = RE.today();
    var s = { untriaged: 0, dueToday: 0, overdue: 0, arrived: RE.arrived().length, waiting: RE.waiting().length, snoozed: 0 };
    S.threads.forEach(function (t) {
      if (!inScope(t)) return;
      if (t.status === 'inbox') s.untriaged++;
      if (t.status === 'snoozed') s.snoozed++;
      if (t.status === 'bucket' && t.due) {
        if (t.due < today) s.overdue++;
        else if (t.due === today) s.dueToday++;
      }
    });
    return s;
  };

  // ───────────────────────── actions ─────────────────────────

  function bucketName(id) {
    var b = S.buckets.filter(function (x) { return x.id === id; })[0];
    if (!b) throw new Error('reemail: no bucket ' + id);
    return b.name;
  }

  RE.setAccount = function (id) {
    if (id !== 'all' && !S.accounts.some(function (a) { return a.id === id; })) throw new Error('reemail: no account ' + id);
    S.activeAccountId = id;
    save();
    emit({ type: 'account' });
  };

  /** File a thread into a bucket, with an optional due date ('YYYY-MM-DD' or null). */
  RE.triage = function (threadId, bucketId, due) {
    var t = RE.thread(threadId);
    return act('Moved to ' + bucketName(bucketId), function () {
      t.status = 'bucket'; t.bucketId = bucketId; t.due = due || null; t.unread = false; t.wake = null; t.returnedAt = null;
    });
  };

  RE.setDue = function (threadId, due) {
    var t = RE.thread(threadId);
    var label = 'Due date removed';
    if (due) {
      var d = RE.fmt.due(due);
      // "Due today" / "Due tomorrow", but weekdays and months keep their capital: "Due Friday".
      if (d.days < -1) {
        // A date already passed reads as a date: "Due Sat 28 Nov", not "Due since sat".
        var p = parseYmd(due);
        label = 'Due ' + WEEKDAYS[p.getDay()] + ' ' + p.getDate() + ' ' + MONTHS[p.getMonth()];
      } else label = 'Due ' + (d.days >= 2 ? d.label : d.label.toLowerCase());
    }
    return act(label, function () { t.due = due || null; });
  };

  /** Finished with it: out of the inbox or bucket, nothing more to do. */
  RE.done = function (threadId) {
    var t = RE.thread(threadId);
    return act('Done', function () { t.status = 'done'; t.due = null; t.unread = false; t.wake = null; t.returnedAt = null; });
  };

  RE.trash = function (threadId) {
    var t = RE.thread(threadId);
    return act('Binned', function () { t.status = 'trash'; t.due = null; t.unread = false; t.wake = null; t.returnedAt = null; t.pin = null; });
  };

  /** Back to untriaged. */
  RE.untriage = function (threadId) {
    var t = RE.thread(threadId);
    return act('Back to new', function () { t.status = 'inbox'; t.bucketId = null; t.due = null; t.wake = null; });
  };

  /** Mark read. Not undoable: it is not a decision. */
  RE.markRead = function (threadId) {
    var t = RE.thread(threadId);
    if (!t.unread) return;
    t.unread = false;
    save();
    emit({ type: 'change', label: null });
  };

  /** Fake-send a reply: appends your message to the thread. */
  RE.reply = function (threadId, text) {
    var t = RE.thread(threadId);
    var acct = RE.accountOf(t);
    return act('Reply sent', function () {
      t.messages.push({
        id: 'x' + (++uid), from: { name: acct.name, email: acct.email }, to: [t.from], mine: true,
        body: text, snippet: text.replace(/\s+/g, ' ').slice(0, 140), date: Date.now(), injected: true
      });
      t.unread = false;
    });
  };

  /**
   * Start waiting on mail from someone. { who, email?, note?, accountId? }
   * `who` is free text (a name, an address or a company). Returns the wait.
   */
  RE.addWaiting = function (w) {
    if (!w || !w.who || !String(w.who).trim()) throw new Error('reemail: addWaiting needs { who }');
    var accountId = w.accountId || (S.activeAccountId === 'all' ? S.accounts[0].id : S.activeAccountId);
    var wait = {
      id: 'w' + (++uid) + 'u', accountId: accountId, who: String(w.who).trim(), email: w.email || null,
      note: w.note || '', createdAt: Date.now(), threadId: null, arrivedAt: null, acked: false
    };
    act('Waiting on ' + wait.who, function () { S.waiting.push(wait); });
    return wait;
  };

  /** Wait for a reply on a thread you are looking at (from its sender). */
  RE.waitOnThread = function (threadId) {
    var t = RE.thread(threadId);
    return RE.addWaiting({ who: t.from.name, email: t.from.email, note: t.subject.replace(/^(re|fwd?):\s*/i, ''), accountId: t.accountId });
  };

  RE.removeWaiting = function (waitId) {
    var w = S.waiting.filter(function (x) { return x.id === waitId; })[0];
    if (!w) throw new Error('reemail: no wait ' + waitId);
    return act('Stopped waiting on ' + w.who, function () {
      S.waiting = S.waiting.filter(function (x) { return x.id !== waitId; });
    });
  };

  /** The user has seen the arrival. The thread itself stays wherever it is (normally untriaged). */
  RE.ackArrival = function (waitId) {
    var w = S.waiting.filter(function (x) { return x.id === waitId; })[0];
    if (!w) throw new Error('reemail: no wait ' + waitId);
    return act('Got it', function () { w.acked = true; });
  };

  RE.addBucket = function (name) {
    name = String(name).trim();
    if (!name) throw new Error('reemail: a bucket needs a name');
    var b = { id: 'b' + (++uid), name: name, hue: BUCKET_HUES[S.buckets.length % BUCKET_HUES.length] };
    act('New bucket ' + name, function () { S.buckets.push(b); });
    return b;
  };

  RE.renameBucket = function (bucketId, name) {
    var b = S.buckets.filter(function (x) { return x.id === bucketId; })[0];
    if (!b) throw new Error('reemail: no bucket ' + bucketId);
    return act('Renamed', function () { b.name = String(name).trim(); });
  };

  RE.canUndo = function () { return undoStack.length > 0; };
  /** Label of the action undo would revert, e.g. "Moved to Reply". null if nothing to undo. */
  RE.undoLabel = function () { return undoStack.length ? undoStack[undoStack.length - 1].label : null; };
  RE.undo = function () {
    var last = undoStack.pop();
    if (!last) return null;
    // Mail that arrived after the snapshot is not something the user did, so it survives the undo.
    var arrivedSince = S.threads.filter(function (t) { return t.injected; });
    var waitsNow = S.waiting;
    var accountNow = S.activeAccountId; // switching account is navigation, not something to undo
    applyOverlay(JSON.parse(last.overlay));
    S.activeAccountId = accountNow;
    arrivedSince.reverse().forEach(function (t) {
      if (S.threads.some(function (x) { return x.id === t.id; })) return;
      S.threads.unshift(t);
      var was = waitsNow.filter(function (w) { return w.threadId === t.id; })[0];
      var now = was && S.waiting.filter(function (w) { return w.id === was.id; })[0];
      if (now) { now.threadId = was.threadId; now.arrivedAt = was.arrivedAt; now.acked = was.acked; }
    });
    uid = Math.max(uid, arrivedSince.length ? Math.max.apply(null, arrivedSince.map(function (t) { return +t.id.slice(1); })) : 0);
    save();
    emit({ type: 'undo', label: last.label });
    return last.label;
  };

  // ───────────────────────── several actions as one step ─────────────────────────

  /**
   * Run several actions as ONE undo step with one change event:
   *   RE.batch('Moved 6 to Read', function () { ids.forEach(function (id) { RE.triage(id, 'read'); }); });
   *   RE.batch('Waiting on Jules', function () { RE.waitOnThread(id); RE.done(id); });
   * Returns whatever fn returns. Batches do not nest.
   */
  RE.batch = function (label, fn) {
    if (batching) throw new Error('reemail: RE.batch cannot be nested');
    var before = JSON.stringify(overlay());
    var result;
    batching = true;
    try { result = fn(); } finally { batching = false; }
    undoStack.push({ label: label, overlay: before });
    if (undoStack.length > UNDO_LIMIT) undoStack.shift();
    save();
    emit({ type: 'change', label: label });
    return result;
  };

  // ───────────────────────── snooze ─────────────────────────

  /**
   * Not now: the thread leaves, and comes back as new mail at `when`.
   * when: a time in ms (see RE.fmt.snoozeChoices) or a 'YYYY-MM-DD' date (8am that day).
   */
  RE.snooze = function (threadId, when) {
    var t = RE.thread(threadId);
    var at = when;
    if (typeof when === 'string') { var d = parseYmd(when); d.setHours(8, 0, 0, 0); at = d.getTime(); }
    if (typeof at !== 'number' || isNaN(at)) throw new Error('reemail: snooze needs a time in ms or a YYYY-MM-DD date, got ' + when);
    return act('Snoozed until ' + RE.fmt.wake(at), function () {
      t.status = 'snoozed'; t.wake = at; t.bucketId = null; t.due = null; t.unread = false; t.returnedAt = null;
    });
  };

  /** Snoozed threads in scope, the next one to come back first. */
  RE.snoozed = function () {
    return S.threads.filter(function (t) { return t.status === 'snoozed' && inScope(t); })
      .sort(function (a, b) { return a.wake - b.wake; });
  };

  function wakeThread(t, now) {
    t.status = 'inbox'; t.bucketId = null; t.due = null; t.wake = null; t.returnedAt = now; t.unread = true;
  }

  /** Bring a snoozed thread back now. It returns as new mail with t.returnedAt set. */
  RE.wake = function (threadId) {
    var t = RE.thread(threadId);
    if (t.status !== 'snoozed') throw new Error('reemail: thread ' + threadId + ' is not snoozed');
    return act('Brought back', function () { wakeThread(t, Date.now()); });
  };

  /** Wake every snoozed thread whose time has come. Returns how many came back. Not an undo step: time did it. */
  function wakeDue(now) {
    var n = 0;
    S.threads.forEach(function (t) {
      if (t.status === 'snoozed' && t.wake <= now) { wakeThread(t, now); n++; }
    });
    return n;
  }

  // ───────────────────────── picked for today ─────────────────────────

  /** Pick a thread for today. The picks are a short, ordered set; the mockup decides the limit. */
  RE.pin = function (threadId) {
    var t = RE.thread(threadId);
    if (t.pin !== null) return;
    return act('Picked for today', function () { t.pin = ++uid; });
  };

  RE.unpin = function (threadId) {
    var t = RE.thread(threadId);
    if (t.pin === null) return;
    return act('Not today', function () { t.pin = null; });
  };

  /** Today's picks in scope, in the order they were picked. Includes ones already done (t.status === 'done'). */
  RE.pinned = function () {
    return S.threads.filter(function (t) { return t.pin !== null && t.status !== 'trash' && inScope(t); })
      .sort(function (a, b) { return a.pin - b.pin; });
  };

  /** Start a fresh day: forget every pick in scope. */
  RE.clearPins = function () {
    var picks = RE.pinned();
    if (!picks.length) return;
    return act('Cleared today', function () { picks.forEach(function (t) { t.pin = null; }); });
  };

  // ───────────────────────── guesses (stand-ins for what a real client would learn) ─────────────────────────

  var GUESS_MONEY = /invoice|receipt|statement|payment|paypal|refund|remittance|\$\s?\d|billing|\brent\b|your order|order confirm|merchant credit|subscription renew/i;
  var GUESS_DO = /action required|verify|confirm your|\bexpir|reminder|deadline|appointment|booking|\bcase\b|caseid|run failed|\bfailed\b|delivery|parcel|password|security alert|requirements|attention|migration|exceeded|missing|renew/i;
  var GUESS_READ = /newsletter|digest|\bweekly\b|week in |things worth reading|deals|% off|\bsale\b|black friday|cyber monday|bfcm|cashback|explor|new arrivals|introducing|what's new/i;
  var GUESS_BULK_SENDER = /^(no-?reply|do-?not-?reply|donotreply|notifications?|mailer|news|newsletter|marketing|deals|offers|updates|digest|hello|info|team)[@+.-]/i;
  var GUESS_ASK = /\?|let me know|can you|could you|would you|are you able|please (send|confirm|advise|reply)|get back to me|i need|need from you|need you to/i;

  /**
   * A guess at what a thread is and where it probably goes:
   *   { bucketId, kind, why }
   * bucketId: one of the buckets, or null when there is no confident guess (show no suggestion then).
   * kind: 'person' | 'newsletter' | 'receipt' | 'notice'.
   * why: a few words for the UI ("Asks a question"), or null.
   * It reads the subject, the sender and the latest message. It is a keyword guess, nothing cleverer.
   */
  RE.suggest = function (threadId) {
    var t = RE.thread(threadId);
    var has = function (id) { return S.buckets.some(function (b) { return b.id === id; }); };
    var subjectAndSender = t.subject + ' ' + t.from.name + ' ' + t.from.email;
    var latest = t.messages[t.messages.length - 1].body.slice(0, 1200);
    var bulk = GUESS_BULK_SENDER.test(t.from.email) || /unsubscribe|view (this email )?in (your |a )?browser/i.test(latest);
    var person = personLike(t.from.name) && !GUESS_BULK_SENDER.test(t.from.email);

    // Mail from a person is always kind 'person', whatever it is about: it is never bundled with machine mail.
    var kind = function (machineKind) { return person ? 'person' : machineKind; };
    if (GUESS_MONEY.test(subjectAndSender) && has('money')) return { bucketId: 'money', kind: kind('receipt'), why: 'About money' };
    if (person && GUESS_ASK.test(t.subject + ' ' + latest) && has('reply')) return { bucketId: 'reply', kind: 'person', why: 'Asks you something' };
    if (GUESS_DO.test(subjectAndSender) && has('do')) return { bucketId: 'do', kind: kind('notice'), why: 'Wants you to do something' };
    if ((GUESS_READ.test(subjectAndSender) || (bulk && !person)) && has('read')) return { bucketId: 'read', kind: 'newsletter', why: 'Looks like a newsletter' };
    if (person && /^re:/i.test(t.subject) && has('reply')) return { bucketId: 'reply', kind: 'person', why: 'A reply to you' };
    return { bucketId: null, kind: kind('notice'), why: null };
  };

  /**
   * Three one-tap replies fitted to the thread: [{ label, text }]. `label` is the short line to show,
   * `text` is the whole message to hand to RE.reply.
   */
  RE.quickReplies = function (threadId) {
    var t = RE.thread(threadId);
    var latest = t.messages[t.messages.length - 1].body;
    var lines;
    if (/thank/i.test(t.subject + ' ' + latest.slice(0, 200)) && !/\?/.test(latest)) {
      lines = ['You are welcome!', 'Happy to help.', 'Any time.'];
    } else if (GUESS_ASK.test(t.subject + ' ' + latest.slice(0, 1200))) {
      lines = ['Yes, that works.', 'Not this time, sorry.', 'Let me check and get back to you.'];
    } else {
      lines = ['Thanks, got it.', 'Will do.', 'Let me get back to you on this.'];
    }
    var hello = personLike(t.from.name) ? 'Hi ' + RE.fmt.first(t.from.name) + ',' : 'Hi,';
    var me = RE.fmt.first(RE.accountOf(t).name);
    return lines.map(function (line) { return { label: line, text: hello + '\n\n' + line + '\n\n' + me }; });
  };

  /**
   * Find threads in scope by sender or subject. Every word typed must appear. Newest first.
   * Looks at everything except the bin. `limit` defaults to 3: this is for jumping to something, not for listing.
   */
  RE.find = function (query, limit) {
    var words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    return S.threads.filter(function (t) {
      if (t.status === 'trash' || !inScope(t)) return false;
      var hay = (t.from.name + ' ' + t.from.email + ' ' + t.subject).toLowerCase();
      return words.every(function (w) { return hay.indexOf(w) !== -1; });
    }).sort(byNewest).slice(0, limit || 3);
  };

  // ───────────────────────── demo hooks (drive the fake world) ─────────────────────────

  var NEW_MAIL = [
    ['Rowan Achterberg', 'rowan@achterberg.example', 'Quick question about Thursday',
      'Hi,\n\nAre we still meeting Thursday? If so, would 10:30 work instead of 10? I have a school drop-off that morning.\n\nRowan'],
    ['Linden Post', 'tracking@lindenpost.example', 'Your parcel is out for delivery',
      'Your parcel LP 4471 2209 is on the van and should arrive today between 1pm and 5pm. No signature is needed.'],
    ['Imogen Clarke', 'imogen@clarke.example', 'Thank you!',
      'Just a note to say thanks for sorting that out so quickly. It made my week a lot easier.\n\nImogen'],
    ['Ledgerly', 'billing@ledgerly.example', 'Invoice INV-3381 for $48.00',
      'Your monthly invoice is ready.\n\nAmount: $48.00\nDue in 14 days.\n\nIt will be paid automatically from the card on file.'],
    ['Farid Rahimi', 'farid@rahimi.example', 'Can you send me that file again?',
      'Sorry, I have lost the attachment you sent last week. Could you send it through again when you get a chance? No rush, any time before Monday.'],
    ['The Weekly Brief', 'hello@weeklybrief.example', 'Five things worth reading this week',
      'A short one this week. Five links, no fluff, and a chart about how long people actually spend in their inbox.']
  ];
  var newMailCursor = 0;

  function matchWait(thread) {
    var email = thread.from.email.toLowerCase();
    var name = thread.from.name.toLowerCase();
    return S.waiting.filter(function (w) {
      if (w.threadId || w.accountId !== thread.accountId) return false;
      if (w.email) return w.email.toLowerCase() === email;
      var who = w.who.toLowerCase();
      return email.indexOf(who) !== -1 || name.indexOf(who) !== -1 || who.indexOf(name) !== -1;
    })[0] || null;
  }

  function inject(accountId, from, subject, body) {
    var acct = S.accounts.filter(function (a) { return a.id === accountId; })[0];
    var id = 'n' + (++uid);
    var thread = {
      id: id, accountId: accountId, subject: subject, from: from, date: Date.now(),
      snippet: body.replace(/\s+/g, ' ').slice(0, 140), attachments: [],
      messages: [{
        id: id + 'm0', from: from, to: [{ name: acct.name, email: acct.email }], mine: false, body: body,
        snippet: body.replace(/\s+/g, ' ').slice(0, 140), date: Date.now()
      }],
      unread: true, status: 'inbox', bucketId: null, due: null, wake: null, returnedAt: null, pin: null, injected: true
    };
    S.threads.unshift(thread);
    var wait = matchWait(thread);
    if (wait) { wait.threadId = id; wait.arrivedAt = Date.now(); wait.acked = false; }
    save();
    emit({ type: 'change', label: null });
    if (wait) emit({ type: 'arrival', wait: wait, thread: thread });
    return { thread: thread, wait: wait };
  }

  function demoAccountId() { return S.activeAccountId === 'all' ? S.accounts[0].id : S.activeAccountId; }

  RE.demo = RE.demo || {};

  /** A new, ordinary email lands in the active account. Returns { thread, wait }. */
  RE.demo.deliverNew = function () {
    var m = NEW_MAIL[newMailCursor++ % NEW_MAIL.length];
    return inject(demoAccountId(), { name: m[0], email: m[1] }, m[2], m[3]);
  };

  /**
   * The email you are waiting on lands. Uses the given wait, else the oldest pending wait in scope.
   * Returns { thread, wait }, or null when nothing is being waited on.
   */
  RE.demo.deliverWaited = function (waitId) {
    var pending = RE.waiting();
    var w = waitId ? S.waiting.filter(function (x) { return x.id === waitId; })[0] : pending[0];
    if (!w) return null;
    var email = w.email || (w.who.indexOf('@') !== -1 ? w.who : w.who.toLowerCase().replace(/[^a-z0-9]+/g, '.') + '@mail.example');
    var topic = w.note ? w.note.replace(/^((re|fwd?):\s*)+/i, '') : '';
    var subject = topic ? 'Re: ' + topic : 'Getting back to you';
    var body = 'Hi ' + RE.fmt.first(RE.accountOf(w).name) + ',\n\nSorry for the wait. ' +
      (topic ? 'About "' + topic + '": that is all sorted on my side now.' : 'Here is what you were after.') +
      '\n\nLet me know if you need anything else.\n\n' + RE.fmt.first(w.who);
    return inject(w.accountId, { name: w.who, email: email }, subject, body);
  };

  RE.demo.pendingWaits = function () { return RE.waiting().length; };

  /** Time passes: every snoozed thread in scope comes back now. Returns how many did. */
  RE.demo.wakeSnoozed = function () {
    var now = Date.now();
    var back = RE.snoozed();
    back.forEach(function (t) { wakeThread(t, now); });
    if (back.length) { save(); emit({ type: 'change', label: null }); }
    return back.length;
  };

  /** Wipe this mockup's saved state and reload. */
  RE.demo.reset = function () {
    store.remove(NS);
    location.reload();
  };

  /** Switch between real imported mail ('local') and invented mail ('sample'), then reload. */
  RE.demo.useSeed = function (kind) {
    store.set('reemail:seedPref', kind);
    var url = new URL(location.href);
    url.searchParams.delete('seed');
    location.replace(url.toString());
  };
})();
