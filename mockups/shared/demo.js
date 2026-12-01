/* The demo control: a faint dot in one corner that drives the fake world (new mail arrives,
 * the mail you were waiting on arrives, reset). It is scaffolding for testing the mockups, not
 * part of any design, so it lives in a shadow root and stays out of the way until clicked.
 */
(function () {
  'use strict';
  var RE = window.RE;
  if (!RE) throw new Error('demo.js must load after core.js');

  var CSS = [
    ':host{all:initial;position:fixed;z-index:2147483000;font:13px/1.35 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#1c1c1e}',
    ':host(.br){right:14px;bottom:14px}:host(.bl){left:14px;bottom:14px}:host(.tr){right:14px;top:14px}:host(.tl){left:14px;top:14px}',
    '.dot{all:unset;box-sizing:border-box;width:26px;height:26px;border-radius:50%;display:grid;place-items:center;cursor:pointer;',
    'background:rgba(127,127,127,.18);color:rgba(127,127,127,.9);font-size:11px;font-weight:600;letter-spacing:.02em;opacity:.55;transition:opacity .15s}',
    '.dot:hover,.dot:focus-visible{opacity:1;outline:2px solid rgba(127,127,127,.6);outline-offset:2px}',
    '.panel{position:absolute;width:248px;padding:10px;border-radius:14px;background:#fff;box-shadow:0 12px 40px rgba(0,0,0,.28),0 0 0 1px rgba(0,0,0,.08);display:none}',
    ':host(.br) .panel{right:0;bottom:36px}:host(.bl) .panel{left:0;bottom:36px}:host(.tr) .panel{right:0;top:36px}:host(.tl) .panel{left:0;top:36px}',
    ':host(.open) .panel{display:block}',
    '.title{font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:#8a8a8e;padding:4px 8px 6px}',
    'button.row,a.row{all:unset;box-sizing:border-box;display:block;width:100%;padding:8px;border-radius:8px;cursor:pointer;color:#1c1c1e}',
    'button.row:hover,a.row:hover,button.row:focus-visible,a.row:focus-visible{background:#f0f0f2}',
    'button.row[disabled]{color:#b0b0b5;cursor:default;background:none}',
    'button.row[hidden]{display:none}',
    '.sub{display:block;font-size:11.5px;color:#8a8a8e;margin-top:1px}',
    'hr{border:0;border-top:1px solid #ececef;margin:6px 0}',
    '.said{padding:6px 8px;font-size:12px;color:#3a7d44;min-height:16px}'
  ].join('');

  RE.demo = RE.demo || {};

  RE.demo.mount = function (corner) {
    if (document.getElementById('re-demo')) return;
    var host = document.createElement('div');
    host.id = 're-demo';
    host.className = corner;
    var root = host.attachShadow({ mode: 'open' });
    root.innerHTML =
      '<style>' + CSS + '</style>' +
      '<div class="panel" role="dialog" aria-label="Demo controls">' +
        '<div class="title">Demo controls</div>' +
        '<button class="row" data-do="new">A new email arrives</button>' +
        '<button class="row" data-do="waited">The email I am waiting on arrives<span class="sub" data-waits></span></button>' +
        '<button class="row" data-do="wake" hidden>Snoozed mail comes back<span class="sub" data-snoozed></span></button>' +
        '<div class="said" data-said></div>' +
        '<hr>' +
        '<button class="row" data-do="seed"><span data-seed></span><span class="sub" data-seedsub></span></button>' +
        '<button class="row" data-do="reset">Reset this mockup<span class="sub">Puts all mail back as it started</span></button>' +
        '<a class="row" href="../index.html">All mockups</a>' +
      '</div>' +
      '<button class="dot" aria-label="Demo controls" title="Demo controls">demo</button>';
    document.body.appendChild(host);

    var said = root.querySelector('[data-said]');
    var saidTimer = null;
    function say(text) {
      said.textContent = text;
      clearTimeout(saidTimer);
      saidTimer = setTimeout(function () { said.textContent = ''; }, 2600);
    }

    function refresh() {
      var n = RE.demo.pendingWaits();
      var waited = root.querySelector('[data-do="waited"]');
      waited.disabled = n === 0;
      root.querySelector('[data-waits]').textContent = n === 0
        ? 'Nothing pending here. Add a "waiting on" first.'
        : 'Waiting on ' + n + ' in this account';
      // Only mockups with a snooze ever have something snoozed, so the row stays out of the others.
      var snoozed = RE.snoozed().length;
      root.querySelector('[data-do="wake"]').hidden = snoozed === 0;
      root.querySelector('[data-snoozed]').textContent = snoozed + ' snoozed in this account';
      var local = RE.seedKind() === 'local';
      var seedBtn = root.querySelector('[data-do="seed"]');
      seedBtn.disabled = !RE.hasLocalSeed();
      root.querySelector('[data-seed]').textContent = local ? 'Switch to invented sample mail' : 'Switch to my real mail';
      root.querySelector('[data-seedsub]').textContent = RE.hasLocalSeed()
        ? (local ? 'Now showing: your Mailspring import' : 'Now showing: invented sample mail')
        : 'No import found. Run tools/import_mailspring.py';
    }

    root.querySelector('.dot').addEventListener('click', function () {
      host.classList.toggle('open');
      refresh();
    });
    root.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-do]');
      if (!btn || btn.disabled) return;
      var what = btn.getAttribute('data-do');
      if (what === 'new') {
        var r = RE.demo.deliverNew();
        say('Delivered: ' + r.thread.from.name);
      } else if (what === 'waited') {
        var w = RE.demo.deliverWaited();
        if (w) say('Delivered: ' + w.thread.from.name);
      } else if (what === 'wake') {
        say(RE.demo.wakeSnoozed() + ' came back');
      } else if (what === 'seed') {
        RE.demo.useSeed(RE.seedKind() === 'local' ? 'sample' : 'local');
      } else if (what === 'reset') {
        RE.demo.reset();
      }
      refresh();
    });
    document.addEventListener('pointerdown', function (e) {
      if (host.classList.contains('open') && e.target !== host) host.classList.remove('open');
    });
    RE.on(refresh);
  };
})();
