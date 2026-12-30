// Gmail-style rich reply/forward UI shown inside reemail's "view as sent" (v) modal when pressing r (or a / f).
// Mirrors standard Gmail's compose card, Material 3 styling, full 11-font list, 4 sizes, 64-swatch text & background
// colour grid, alignment, lists, indent/outdent, quote, strikethrough, remove formatting, undo/redo, links, emoji
// picker, pasted/inserted inline images (Small | Best fit | Original size | Remove), attachments, and To/Cc pills.
(function () {
  'use strict';

  var MAC = /Mac|iP(hone|ad|od)/.test(navigator.platform);
  var MOD = MAC ? '⌘' : 'Ctrl+';

  var FONTS = [
    { id: '', label: 'Sans Serif', stack: '' },
    { id: 'serif', label: 'Serif', stack: '"Times New Roman", Times, serif' },
    { id: 'mono', label: 'Fixed Width', stack: 'monospace' },
    { id: 'wide', label: 'Wide', stack: '"Arial Black", Gadget, sans-serif' },
    { id: 'narrow', label: 'Narrow', stack: '"Arial Narrow", Arial, sans-serif' },
    { id: 'comic', label: 'Comic Sans MS', stack: '"Comic Sans MS", cursive, sans-serif' },
    { id: 'garamond', label: 'Garamond', stack: 'Garamond, "Times New Roman", serif' },
    { id: 'georgia', label: 'Georgia', stack: 'Georgia, serif' },
    { id: 'tahoma', label: 'Tahoma', stack: 'Tahoma, Geneva, sans-serif' },
    { id: 'trebuchet', label: 'Trebuchet MS', stack: '"Trebuchet MS", Helvetica, sans-serif' },
    { id: 'verdana', label: 'Verdana', stack: 'Verdana, Geneva, sans-serif' }
  ];

  var SIZES = [
    { id: 'small', label: 'Small', cmd: '2', css: 'small', preview: '11px' },
    { id: 'normal', label: 'Normal', cmd: '3', css: '', preview: '14px' },
    { id: 'large', label: 'Large', cmd: '4', css: 'large', preview: '18px' },
    { id: 'huge', label: 'Huge', cmd: '6', css: 'xx-large', preview: '26px' }
  ];

  // Standard Gmail 8x8 colour palette (grays row + 8 hue columns x 7 shades).
  var PALETTE = [
    '#000000', '#444444', '#666666', '#999999', '#cccccc', '#eeeeee', '#f3f3f3', '#ffffff',
    '#ff0000', '#ff9900', '#ffff00', '#00ff00', '#00ffff', '#0000ff', '#9900ff', '#ff00ff',
    '#f4cccc', '#fce5cd', '#fff2cc', '#d9ead3', '#d0e0e3', '#cfe2f3', '#d9d2e9', '#ead1dc',
    '#ea9999', '#f9cb9c', '#ffe599', '#b6d7a8', '#a2c4c9', '#9fc5e8', '#b4a7d6', '#d5a6bd',
    '#e06666', '#f6b26b', '#ffd966', '#93c47d', '#76a5af', '#6fa8dc', '#8e7cc3', '#c27ba0',
    '#cc0000', '#e69138', '#f1c232', '#6aa84f', '#45818e', '#3d85c6', '#674ea7', '#a64d79',
    '#990000', '#b45f06', '#bf9000', '#38761d', '#134f5c', '#0b5394', '#351c75', '#741b47',
    '#660000', '#783f04', '#7f6000', '#274e13', '#0c343d', '#073763', '#20124d', '#4c1130'
  ];

  var EMOJIS = [
    { cat: 'Smileys', items: [
      ['😀', 'grinning smile happy'], ['😃', 'smiley happy'], ['😄', 'smile'], ['😁', 'grin'],
      ['😅', 'sweat smile'], ['😂', 'joy laugh tears'], ['🤣', 'rofl laugh'], ['😊', 'blush warm smile'],
      ['😇', 'halo innocent'], ['🙂', 'slightly smiling'], ['😉', 'wink'], ['😌', 'relieved'],
      ['😍', 'heart eyes love'], ['🥰', 'smiling hearts'], ['😘', 'kiss'], ['😋', 'yum'],
      ['😎', 'cool sunglasses'], ['🥳', 'party celebrate'], ['🤔', 'thinking hmm'], ['🤨', 'raised eyebrow'],
      ['😐', 'neutral'], ['🙄', 'eye roll'], ['😬', 'grimace awkward'], ['😮', 'open mouth surprised'],
      ['😢', 'cry sad'], ['😭', 'sob cry'], ['😤', 'triumph huff'], ['😡', 'angry'],
      ['🤯', 'mind blown'], ['😴', 'sleeping tired'], ['🤒', 'sick'], ['🤗', 'hugging hug']
    ]},
    { cat: 'Gestures', items: [
      ['👍', 'thumbs up yes ok good'], ['👎', 'thumbs down no'], ['👌', 'ok hand'], ['✌️', 'peace victory'],
      ['🤞', 'crossed fingers luck'], ['👏', 'clap applause'], ['🙌', 'raising hands yay'], ['🤝', 'handshake deal'],
      ['🙏', 'please thanks pray'], ['👋', 'wave hello hi bye'], ['💪', 'strong muscle'], ['✍️', 'writing'],
      ['👀', 'eyes looking'], ['👉', 'point right'], ['👇', 'point down'], ['👆', 'point up']
    ]},
    { cat: 'Hearts & Marks', items: [
      ['❤️', 'red heart love'], ['🧡', 'orange heart'], ['💛', 'yellow heart'], ['💚', 'green heart'],
      ['💙', 'blue heart'], ['💜', 'purple heart'], ['✨', 'sparkles'], ['🔥', 'fire hot'],
      ['🎉', 'tada party celebrate'], ['🎊', 'confetti'], ['💯', '100 hundred'], ['⭐', 'star'],
      ['✅', 'check done yes green'], ['❌', 'cross x no'], ['⚠️', 'warning alert'], ['❗', 'exclamation important'],
      ['❓', 'question'], ['💡', 'idea bulb'], ['📌', 'pin'], ['🚀', 'rocket launch']
    ]},
    { cat: 'Work & Time', items: [
      ['📅', 'calendar date'], ['📆', 'schedule'], ['⏰', 'alarm clock time'], ['⏳', 'hourglass waiting'],
      ['📧', 'email mail'], ['📎', 'paperclip attachment'], ['📄', 'document file'], ['📊', 'chart graph'],
      ['📈', 'chart up'], ['📉', 'chart down'], ['💼', 'briefcase work'], ['💻', 'laptop computer'],
      ['📱', 'phone mobile'], ['☕', 'coffee'], ['🍵', 'tea'], ['🍕', 'pizza']
    ]}
  ];

  var AVATAR_COLORS = ['#1a73e8', '#1e8e3e', '#d93025', '#e37400', '#9334e6', '#00897b', '#c2185b', '#3949ab'];
  var ALLOWED_IMAGE_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
  var FONT_SENTINEL = 'ReemailGmailDefaultFont';
  var COLOR_SENTINEL = 'rgb(1, 2, 3)';
  var COLOR_SENTINEL_HEX = '#010203';

  var ICO = {
    reply: '<svg viewBox="0 0 24 24"><path d="M10 9V5l-7 7 7 7v-4.1c5 0 8.5 1.6 11 5.1-1-5-4-10-11-11z"/></svg>',
    replyAll: '<svg viewBox="0 0 24 24"><path d="M7 8V5l-7 7 7 7v-3l-4-4 4-4zm6 1V5l-7 7 7 7v-4.1c5 0 8.5 1.6 11 5.1-1-5-4-10-11-11z"/></svg>',
    forward: '<svg viewBox="0 0 24 24"><path d="M14 9V5l7 7-7 7v-4.1c-5 0-8.5 1.6-11 5.1 1-5 4-10 11-11z"/></svg>',
    caret: '<svg viewBox="0 0 24 24"><path d="M7 10l5 5 5-5z"/></svg>',
    expand: '<svg viewBox="0 0 24 24"><path d="M15 3h6v6h-2V6.41l-4.29 4.3-1.42-1.42L17.59 5H15V3zM9 21H3v-6h2v2.59l4.29-4.3 1.42 1.42L6.41 19H9v2z"/></svg>',
    shrink: '<svg viewBox="0 0 24 24"><path d="M14 10V4h2v2.59l4.29-4.3 1.42 1.42L17.41 8H20v2h-6zM10 14v6H8v-2.59l-4.29 4.3-1.42-1.42L6.59 16H4v-2h6z"/></svg>',
    undo: '<svg viewBox="0 0 24 24"><path d="M12.5 8c-2.65 0-5.05.99-6.9 2.6L2 7v9h9l-3.62-3.62c1.39-1.16 3.16-1.88 5.12-1.88 3.54 0 6.55 2.31 7.6 5.5l2.37-.78C21.08 11.03 17.15 8 12.5 8z"/></svg>',
    redo: '<svg viewBox="0 0 24 24"><path d="M18.4 10.6C16.55 8.99 14.15 8 11.5 8c-4.65 0-8.58 3.03-9.96 7.22L3.9 16c1.05-3.19 4.05-5.5 7.6-5.5 1.95 0 3.73.72 5.12 1.88L13 16h9V7l-3.6 3.6z"/></svg>',
    size: '<svg viewBox="0 0 24 24"><path d="M9 4v3h5v12h3V7h5V4H9zm-6 8h3v7h3v-7h3V9H3v3z"/></svg>',
    bold: '<svg viewBox="0 0 24 24"><path d="M15.6 10.79c.97-.67 1.65-1.77 1.65-2.79 0-2.26-1.75-4-4-4H7v14h7.04c2.09 0 3.71-1.7 3.71-3.79 0-1.52-.86-2.82-2.15-3.42zM10 6.5h3c.83 0 1.5.67 1.5 1.5s-.67 1.5-1.5 1.5h-3v-3zm3.5 9H10v-3h3.5c.83 0 1.5.67 1.5 1.5s-.67 1.5-1.5 1.5z"/></svg>',
    italic: '<svg viewBox="0 0 24 24"><path d="M10 4v3h2.21l-3.42 8H6v3h8v-3h-2.21l3.42-8H18V4z"/></svg>',
    underline: '<svg viewBox="0 0 24 24"><path d="M12 17c3.31 0 6-2.69 6-6V3h-2.5v8c0 1.93-1.57 3.5-3.5 3.5S8.5 12.93 8.5 11V3H6v8c0 3.31 2.69 6 6 6zm-7 2v2h14v-2H5z"/></svg>',
    alignLeft: '<svg viewBox="0 0 24 24"><path d="M15 15H3v2h12v-2zm0-8H3v2h12V7zM3 13h18v-2H3v2zm0 8h18v-2H3v2zM3 3v2h18V3H3z"/></svg>',
    alignCenter: '<svg viewBox="0 0 24 24"><path d="M7 15v2h10v-2H7zm-4 6h18v-2H3v2zm0-8h18v-2H3v2zm4-6v2h10V7H7zM3 3v2h18V3H3z"/></svg>',
    alignRight: '<svg viewBox="0 0 24 24"><path d="M3 21h18v-2H3v2zm6-4h12v-2H9v2zm-6-4h18v-2H3v2zm6-4h12V7H9v2zM3 3v2h18V3H3z"/></svg>',
    ol: '<svg viewBox="0 0 24 24"><path d="M2 17h2v.5H3v1h1v.5H2v1h3v-4H2v1zm1-9h1V4H2v1h1v3zm-1 3h1.8L2 13.1v.9h3v-1H3.2L5 10.9V10H2v1zm5-6v2h14V5H7zm0 14h14v-2H7v2zm0-6h14v-2H7v2z"/></svg>',
    ul: '<svg viewBox="0 0 24 24"><path d="M4 10.5c-.83 0-1.5.67-1.5 1.5s.67 1.5 1.5 1.5 1.5-.67 1.5-1.5-.67-1.5-1.5-1.5zm0-6c-.83 0-1.5.67-1.5 1.5S3.17 7.5 4 7.5 5.5 6.83 5.5 6 4.83 4.5 4 4.5zm0 12c-.83 0-1.5.68-1.5 1.5s.68 1.5 1.5 1.5 1.5-.68 1.5-1.5-.67-1.5-1.5-1.5zM7 19h14v-2H7v2zm0-6h14v-2H7v2zm0-8v2h14V5H7z"/></svg>',
    outdent: '<svg viewBox="0 0 24 24"><path d="M11 17h10v-2H11v2zm-8-5l4 4V8l-4 4zm0 9h18v-2H3v2zM3 3v2h18V3H3zm8 6h10V7H11v2zm0 4h10v-2H11v2z"/></svg>',
    indent: '<svg viewBox="0 0 24 24"><path d="M3 21h18v-2H3v2zM3 8v8l4-4-4-4zm8 9h10v-2H11v2zM3 3v2h18V3H3zm8 6h10V7H11v2zm0 4h10v-2H11v2z"/></svg>',
    quote: '<svg viewBox="0 0 24 24"><path d="M6 17h3l2-4V7H5v6h3zm8 0h3l2-4V7h-6v6h3z"/></svg>',
    strike: '<svg viewBox="0 0 24 24"><path d="M10 19h4v-3h-4v3zM5 4v3h5v3h4V7h5V4H5zM3 14h18v-2H3v2z"/></svg>',
    clear: '<svg viewBox="0 0 24 24"><path d="M3.27 5L2 6.27l6.97 6.97L6.5 19h3l1.57-3.66L16.73 21 18 19.73 3.55 5.27 3.27 5zM6 5v.18L8.82 8h2.4l-.72 1.68 2.1 2.1L14.21 8H20V5H6z"/></svg>',
    fmtToggle: '<svg viewBox="0 0 24 24"><path d="M5 17v2h14v-2H5zm4.5-4.2h5l.9 2.2h2.1L12.75 4h-1.5L6.5 15h2.1l.9-2.2zM12 5.98L13.87 11h-3.74L12 5.98z"/></svg>',
    attach: '<svg viewBox="0 0 24 24"><path d="M16.5 6v11.5c0 2.21-1.79 4-4 4s-4-1.79-4-4V5a2.5 2.5 0 015 0v10.5c0 .55-.45 1-1 1s-1-.45-1-1V6H10v9.5a2.5 2.5 0 005 0V5c0-2.21-1.79-4-4-4S7 2.79 7 5v12.5c0 3.04 2.46 5.5 5.5 5.5s5.5-2.46 5.5-5.5V6h-1.5z"/></svg>',
    link: '<svg viewBox="0 0 24 24"><path d="M3.9 12c0-1.71 1.39-3.1 3.1-3.1h4V7H7c-2.76 0-5 2.24-5 5s2.24 5 5 5h4v-1.9H7c-1.71 0-3.1-1.39-3.1-3.1zM8 13h8v-2H8v2zm9-6h-4v1.9h4c1.71 0 3.1 1.39 3.1 3.1s-1.39 3.1-3.1 3.1h-4V17h4c2.76 0 5-2.24 5-5s-2.24-5-5-5z"/></svg>',
    emoji: '<svg viewBox="0 0 24 24"><path d="M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm3.5-9c.83 0 1.5-.67 1.5-1.5S16.33 8 15.5 8 14 8.67 14 9.5s.67 1.5 1.5 1.5zm-7 0c.83 0 1.5-.67 1.5-1.5S9.33 8 8.5 8 7 8.67 7 9.5 7.67 11 8.5 11zm3.5 6.5c2.33 0 4.31-1.46 5.11-3.5H6.89c.8 2.04 2.78 3.5 5.11 3.5z"/></svg>',
    photo: '<svg viewBox="0 0 24 24"><path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/></svg>',
    trash: '<svg viewBox="0 0 24 24"><path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>',
    check: '<svg viewBox="0 0 24 24"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>',
    close: '<svg viewBox="0 0 24 24"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>',
    more: '<svg viewBox="0 0 24 24"><path d="M6 10c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm12 0c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm-6 0c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z"/></svg>'
  };

  function esc(s) { return window.RE.esc(s); }
  function low(s) { return String(s || '').toLowerCase(); }

  function avatarColor(str) {
    var s = String(str || ''), h = 0;
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return AVATAR_COLORS[Math.abs(h) % AVATAR_COLORS.length];
  }

  function avatarInitial(p) {
    var label = (p && (p.name || p.email)) || '?';
    return label.trim().charAt(0).toUpperCase() || '?';
  }

  function fmtSize(bytes) {
    if (!bytes && bytes !== 0) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + 'K';
    return (bytes / 1024 / 1024).toFixed(1) + 'M';
  }

  function clonePeople(list) {
    return (list || []).map(function (p) { return { name: p.name || '', email: p.email || '' }; });
  }

  function recipsKey(r) {
    var a = (r.to || []).map(function (p) { return low(p.email); }).sort().join(',');
    var b = (r.cc || []).map(function (p) { return low(p.email); }).sort().join(',');
    return a + '|' + b;
  }

  function parsePersonInput(raw) {
    var s = String(raw || '').trim().replace(/,+$/, '').trim();
    if (!s) return null;
    var m = s.match(/^(.+?)\s*<\s*([^@\s<>]+@[^@\s<>]+\.[^@\s<>]+)\s*>$/);
    if (m) return { name: m[1].replace(/^["']|["']$/g, '').trim(), email: m[2].trim() };
    if (/^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(s)) return { name: '', email: s };
    return null;
  }

  function addUniquePerson(list, p) {
    var em = low(p.email);
    if (list.some(function (x) { return low(x.email) === em; })) return;
    list.push({ name: p.name || '', email: p.email });
  }

  // Persisted drafts per threadId so closing the reply card (Esc) doesn't lose work.
  var drafts = {};
  var contactsCache = null;
  var contactsLoading = false;
  var attSeq = 0;

  // Active Gmail reply card state (mounted inside #as-sent)
  var S = null;
  var savedRange = null;
  var selectedImg = null;
  var activeLink = null;
  var fileAttachInput = null;
  var filePhotoInput = null;

  function ensureContacts() {
    if (contactsCache !== null || contactsLoading) return;
    contactsLoading = true;
    window.RE.contacts().then(function (list) {
      contactsLoading = false;
      contactsCache = list || [];
      if (S) renderSugs();
    }, function () {
      contactsLoading = false;
      if (contactsCache === null) contactsCache = [];
    });
  }

  function ensureFileInputs() {
    if (!fileAttachInput) {
      fileAttachInput = document.createElement('input');
      fileAttachInput.type = 'file';
      fileAttachInput.multiple = true;
      fileAttachInput.hidden = true;
      fileAttachInput.tabIndex = -1;
      document.body.appendChild(fileAttachInput);
      fileAttachInput.addEventListener('change', function () {
        if (fileAttachInput.files && fileAttachInput.files.length) addAttachments(fileAttachInput.files);
        fileAttachInput.value = '';
      });
    }
    if (!filePhotoInput) {
      filePhotoInput = document.createElement('input');
      filePhotoInput.type = 'file';
      filePhotoInput.accept = 'image/png,image/jpeg,image/gif,image/webp';
      filePhotoInput.multiple = true;
      filePhotoInput.hidden = true;
      filePhotoInput.tabIndex = -1;
      document.body.appendChild(filePhotoInput);
      filePhotoInput.addEventListener('change', function () {
        if (filePhotoInput.files && filePhotoInput.files.length) insertImageFiles(filePhotoInput.files);
        filePhotoInput.value = '';
      });
    }
  }

  // ───────── open / close / discard lifecycle ─────────

  function open(opts) {
    // opts: { host, thread, mode: 'reply'|'all'|'forward', onSent, onClose, onStateChange }
    if (!opts || !opts.host || !opts.thread) return;
    ensureFileInputs();
    ensureContacts();
    var t = opts.thread;
    var ld = t.messages && t.messages.length ? t.messages[t.messages.length - 1] : null;
    for (var i = (t.messages || []).length - 1; i >= 0; i--) {
      if (!t.messages[i].mine) { ld = t.messages[i]; break; }
    }
    var fallbackTo = ld && ld.from && ld.from.email ? [{ name: ld.from.name || '', email: ld.from.email }] : [];
    var saved = opts.seed ? null : drafts[t.id];
    var seed = opts.seed || null;
    var mode = opts.mode || (saved ? saved.mode : 'reply');
    var initTo = seed ? clonePeople(seed.to)
      : mode === 'forward' ? (saved && saved.mode === 'forward' ? clonePeople(saved.to) : [])
      : (saved ? clonePeople(saved.to) : fallbackTo);
    var initCc = seed ? clonePeople(seed.cc)
      : mode === 'forward' ? (saved && saved.mode === 'forward' ? clonePeople(saved.cc) : [])
      : (saved ? clonePeople(saved.cc) : []);

    S = {
      host: opts.host,
      thread: t,
      lead: ld,
      mode: mode,
      recips: null,
      editedRecips: seed ? !!seed.editedRecips : !!(saved && saved.editedRecips),
      to: initTo,
      cc: initCc,
      showCc: seed ? !!(seed.cc && seed.cc.length) : !!(saved && (saved.showCc || (saved.cc && saved.cc.length))),
      editRecips: mode === 'forward' || !!(saved && saved.editRecips),
      toText: '',
      ccText: '',
      sugIdx: 0,
      sugClosed: false,
      atts: seed && seed.atts ? seed.atts.slice() : (saved ? saved.atts.slice() : []),
      createdInline: saved ? Object.assign({}, saved.createdInline) : {},
      inFlightInline: [],
      showBar: true,
      expanded: false,
      showTrimmed: false,
      popover: null, // null | 'mode' | 'font' | 'size' | 'color' | 'align' | 'link' | 'emoji'
      emojiCat: 0,
      emojiQuery: '',
      sending: false,
      err: null,
      waiting: false, // Send was pressed while files were still uploading
      el: null,
      draftEl: null,
      onSent: opts.onSent,
      onClose: opts.onClose,
      onStateChange: opts.onStateChange
    };

    var initHtml = seed ? (seed.html || '') : (saved ? saved.html : '');
    renderCard(initHtml);

    var curS = S;
    window.RE.recipients(t.id).then(function (res) {
      if (S !== curS || !res) return;
      S.recips = res;
      if (!S.editedRecips && S.mode !== 'forward') {
        var chosen = S.mode === 'all' ? res.all : res.reply;
        S.to = clonePeople(chosen.to);
        S.cc = clonePeople(chosen.cc);
        if (S.cc.length) S.showCc = true;
        renderRecipients();
      }
    }, function () {});

    setTimeout(function () {
      if (S !== curS) return;
      if (S.mode === 'forward' && !S.to.length && !(seed && seed.pasteFiles && seed.pasteFiles.length)) {
        var toIn = S.el && S.el.querySelector('#gm-to');
        if (toIn) toIn.focus();
      } else if (S.draftEl) {
        placeCaretAtEnd(S.draftEl);
        if (seed && seed.pasteFiles && seed.pasteFiles.length) insertImageFiles(seed.pasteFiles);
      }
    }, 0);
  }

  function hasAllRecips() {
    return !!(S && S.recips && recipsKey(S.recips.reply) !== recipsKey(S.recips.all));
  }

  function persistDraft() {
    if (!S || !S.draftEl) return;
    var st = readDraftState();
    var hasAnything = !st.empty || S.atts.length > 0 || (S.mode === 'forward' && (S.to.length > 0 || S.cc.length > 0));
    if (hasAnything) {
      drafts[S.thread.id] = {
        mode: S.mode,
        html: st.empty ? '' : st.html,
        to: clonePeople(S.to),
        cc: clonePeople(S.cc),
        showCc: S.showCc,
        editRecips: S.editRecips,
        editedRecips: S.editedRecips,
        atts: S.atts.slice(),
        createdInline: Object.assign({}, S.createdInline)
      };
    } else {
      delete drafts[S.thread.id];
      cleanupInlineUploads(S.createdInline, []);
    }
  }

  function close(keepDraft) {
    if (!S) return;
    var onClose = S.onClose;
    if (keepDraft) {
      persistDraft();
    } else {
      var used = [];
      S.inFlightInline.forEach(function (u) { try { u.abort(); } catch (_) {} });
      cleanupInlineUploads(S.createdInline, used);
      S.atts.forEach(function (a) {
        if (a.abort) a.abort();
        else if (a.id) window.RE.deleteUpload(a.id).catch(function () {});
      });
      delete drafts[S.thread.id];
    }
    if (S.host) S.host.innerHTML = '';
    S = null;
    savedRange = null;
    selectedImg = null;
    activeLink = null;
    if (onClose) onClose();
  }

  function cleanupInlineUploads(createdMap, keepIds) {
    var keep = {};
    (keepIds || []).forEach(function (id) { keep[id] = true; });
    Object.keys(createdMap || {}).forEach(function (id) {
      if (!keep[id]) window.RE.deleteUpload(id).catch(function () {});
    });
  }

  // ───────── rendering the Gmail card ─────────

  function renderCard(initialHtml) {
    if (!S || !S.host) return;
    var card = document.createElement('div');
    card.className = 'gm-card' + (S.expanded ? ' gm-expanded' : '');
    card.id = 'gm-card';
    card.innerHTML =
      '<div class="gm-recips" id="gm-recips"></div>' +
      '<div class="gm-err" id="gm-err" hidden></div>' +
      '<div class="gm-body-wrap">' +
        '<div id="gm-draft" class="gm-draft" contenteditable="true" role="textbox" aria-multiline="true" aria-label="Message Body"></div>' +
        '<div class="gm-bubble" id="gm-bubble" hidden></div>' +
        '<div class="gm-trim-wrap">' +
          '<button type="button" class="gm-trim-btn" data-gm-act="trim" title="Show trimmed content" aria-label="Show trimmed content">' + ICO.more + '</button>' +
          '<div class="gm-trim-box" id="gm-trim-box" hidden></div>' +
        '</div>' +
      '</div>' +
      '<div class="gm-atts" id="gm-atts" hidden></div>' +
      '<div class="gm-fmt-wrap" id="gm-fmt-wrap">' +
        '<div class="gm-fmt" id="gm-fmt" role="toolbar" aria-label="Formatting options">' +
          '<button type="button" class="gm-ib" data-gm-cmd="undo" title="Undo (' + MOD + 'Z)">' + ICO.undo + '</button>' +
          '<button type="button" class="gm-ib" data-gm-cmd="redo" title="Redo (' + MOD + 'Shift+Z)">' + ICO.redo + '</button>' +
          '<span class="gm-sep"></span>' +
          '<button type="button" class="gm-tb-dd gm-font-dd" data-gm-pop="font" title="Font"><span id="gm-font-lbl">Sans Serif</span>' + ICO.caret + '</button>' +
          '<span class="gm-sep"></span>' +
          '<button type="button" class="gm-tb-dd" data-gm-pop="size" title="Size">' + ICO.size + ICO.caret + '</button>' +
          '<span class="gm-sep"></span>' +
          '<button type="button" class="gm-ib" data-gm-cmd="bold" title="Bold (' + MOD + 'B)">' + ICO.bold + '</button>' +
          '<button type="button" class="gm-ib" data-gm-cmd="italic" title="Italic (' + MOD + 'I)">' + ICO.italic + '</button>' +
          '<button type="button" class="gm-ib" data-gm-cmd="underline" title="Underline (' + MOD + 'U)">' + ICO.underline + '</button>' +
          '<button type="button" class="gm-tb-dd gm-col-dd" data-gm-pop="color" title="Text color"><span class="gm-col-a" id="gm-col-ind">A</span>' + ICO.caret + '</button>' +
          '<span class="gm-sep"></span>' +
          '<button type="button" class="gm-tb-dd" data-gm-pop="align" title="Align"><span id="gm-align-ico">' + ICO.alignLeft + '</span>' + ICO.caret + '</button>' +
          '<button type="button" class="gm-ib" data-gm-cmd="insertOrderedList" title="Numbered list (' + MOD + 'Shift+7)">' + ICO.ol + '</button>' +
          '<button type="button" class="gm-ib" data-gm-cmd="insertUnorderedList" title="Bulleted list (' + MOD + 'Shift+8)">' + ICO.ul + '</button>' +
          '<button type="button" class="gm-ib" data-gm-cmd="outdent" title="Indent less (' + MOD + '[)">' + ICO.outdent + '</button>' +
          '<button type="button" class="gm-ib" data-gm-cmd="indent" title="Indent more (' + MOD + '])">' + ICO.indent + '</button>' +
          '<button type="button" class="gm-ib" data-gm-cmd="quote" title="Quote (' + MOD + 'Shift+9)">' + ICO.quote + '</button>' +
          '<button type="button" class="gm-ib" data-gm-cmd="strikeThrough" title="Strikethrough (' + MOD + 'Shift+X)">' + ICO.strike + '</button>' +
          '<button type="button" class="gm-ib" data-gm-cmd="clear" title="Remove formatting (' + MOD + '\\)">' + ICO.clear + '</button>' +
        '</div>' +
        '<div class="gm-pop" id="gm-pop" hidden></div>' +
      '</div>' +
      '<div class="gm-foot">' +
        '<button type="button" class="gm-send" id="gm-send" data-gm-act="send" title="Send (' + MOD + 'Enter)">Send</button>' +
        '<button type="button" class="gm-ib gm-fbtn on" id="gm-fmt-btn" data-gm-act="toggle-fmt" title="Formatting options">' + ICO.fmtToggle + '</button>' +
        '<button type="button" class="gm-ib gm-fbtn" data-gm-act="attach" title="Attach files">' + ICO.attach + '</button>' +
        '<button type="button" class="gm-ib gm-fbtn" data-gm-pop="link" title="Insert link (' + MOD + 'K)">' + ICO.link + '</button>' +
        '<button type="button" class="gm-ib gm-fbtn" data-gm-pop="emoji" title="Insert emoji">' + ICO.emoji + '</button>' +
        '<button type="button" class="gm-ib gm-fbtn" data-gm-act="photo" title="Insert photo">' + ICO.photo + '</button>' +
        '<span class="gm-foot-sp"></span>' +
        '<button type="button" class="gm-ib gm-fbtn gm-trash" data-gm-act="discard" title="Discard draft">' + ICO.trash + '</button>' +
      '</div>';

    S.host.innerHTML = '';
    S.host.appendChild(card);
    S.el = card;
    S.draftEl = card.querySelector('#gm-draft');
    S.draftEl.innerHTML = initialHtml || '';
    updatePlaceholder();
    bindCardEvents(card);
    renderRecipients();
    renderAttachments();
    renderError();
    syncToolbarState();
  }

  function updatePlaceholder() {
    if (!S || !S.draftEl) return;
    S.draftEl.setAttribute('data-placeholder', S.mode === 'forward' ? 'Add a note, or leave blank to forward as is...' : '');
    var txt = (S.draftEl.textContent || '').replace(/\u200B/g, '').trim();
    var hasMedia = S.draftEl.querySelector('img, ul, ol, blockquote, table, hr, .gm-img-err') !== null;
    S.draftEl.dataset.empty = (!txt && !hasMedia) ? '1' : '0';
  }

  function renderRecipients() {
    if (!S || !S.el) return;
    var box = S.el.querySelector('#gm-recips');
    if (!box) return;
    var modeIcon = S.mode === 'forward' ? ICO.forward : S.mode === 'all' ? ICO.replyAll : ICO.reply;
    var modeTitle = S.mode === 'forward' ? 'Forward' : S.mode === 'all' ? 'Reply all' : 'Reply';
    var expIcon = S.expanded ? ICO.shrink : ICO.expand;
    var expTitle = S.expanded ? 'Compact reply' : 'Expand reply';

    function pillsHtml(kind, list) {
      return list.map(function (p, i) {
        var lbl = p.name && low(p.name) !== low(p.email) ? p.name : p.email;
        return '<span class="gm-pill" title="' + esc(p.email) + '">' +
          '<span class="gm-pav" style="background:' + avatarColor(p.email || p.name) + '">' + esc(avatarInitial(p)) + '</span>' +
          '<span class="gm-plbl">' + esc(lbl) + '</span>' +
          (S.sending ? '' : '<button type="button" class="gm-px" data-gm-rmpill="' + kind + ':' + i + '" aria-label="Remove ' + esc(p.email) + '">×</button>') +
        '</span>';
      }).join('');
    }

    var ccBtn = !S.showCc && !S.cc.length
      ? '<button type="button" class="gm-cc-btn" data-gm-act="show-cc">Cc</button>'
      : '';

    var topRow = '<div class="gm-rrow">' +
      '<div class="gm-mode-wrap">' +
        '<button type="button" class="gm-mode-btn" data-gm-pop="mode" title="' + esc(modeTitle) + '">' + modeIcon + ICO.caret + '</button>' +
        '<div class="gm-mode-menu" id="gm-mode-menu" hidden></div>' +
      '</div>' +
      '<div class="gm-rfields">' +
        '<div class="gm-rline" data-gm-chipbox="gm-to">' +
          '<span class="gm-rlbl">To</span>' +
          '<div class="gm-pills">' + pillsHtml('to', S.to) +
            '<input id="gm-to" class="gm-rin" autocomplete="off" spellcheck="false" placeholder="' + (S.to.length ? '' : 'Recipients') + '" value="' + esc(S.toText) + '"' + (S.sending ? ' disabled' : '') + '>' +
          '</div>' +
          '<div class="gm-sugs" id="gm-sugs-to" hidden></div>' +
        '</div>' +
        (S.showCc || S.cc.length ?
          '<div class="gm-rline gm-rline-cc" data-gm-chipbox="gm-cc">' +
            '<span class="gm-rlbl">Cc</span>' +
            '<div class="gm-pills">' + pillsHtml('cc', S.cc) +
              '<input id="gm-cc" class="gm-rin" autocomplete="off" spellcheck="false" placeholder="' + (S.cc.length ? '' : 'Cc recipients') + '" value="' + esc(S.ccText) + '"' + (S.sending ? ' disabled' : '') + '>' +
            '</div>' +
            '<div class="gm-sugs" id="gm-sugs-cc" hidden></div>' +
          '</div>' : '') +
      '</div>' +
      '<div class="gm-racts">' +
        ccBtn +
        '<button type="button" class="gm-ib gm-exp-btn" data-gm-act="expand" title="' + expTitle + '">' + expIcon + '</button>' +
      '</div>' +
    '</div>';

    box.innerHTML = topRow;
    renderModeMenu();
    renderSugs();
  }

  function renderModeMenu() {
    if (!S || !S.el) return;
    var menu = S.el.querySelector('#gm-mode-menu');
    if (!menu) return;
    if (S.popover !== 'mode') { menu.hidden = true; menu.innerHTML = ''; return; }
    var rows = [
      { id: 'reply', icon: ICO.reply, label: 'Reply' }
    ];
    if (hasAllRecips()) rows.push({ id: 'all', icon: ICO.replyAll, label: 'Reply all' });
    rows.push({ id: 'forward', icon: ICO.forward, label: 'Forward' });
    menu.innerHTML = rows.map(function (r) {
      return '<button type="button" class="gm-mopt' + (S.mode === r.id ? ' on' : '') + '" data-gm-mode="' + r.id + '">' +
        '<span class="gm-mico">' + r.icon + '</span><span>' + esc(r.label) + '</span></button>';
    }).join('');
    menu.hidden = false;
  }

  /** What Send has to wait for, or null when nothing is uploading. */
  function uploadWait() {
    if (S.draftEl.querySelector('img[data-uploading]')) return 'Wait for your images to finish uploading before sending.';
    if (S.atts.some(function (a) { return a.state === 'uploading'; })) return 'Wait for your attachments to finish uploading before sending.';
    return null;
  }

  /** Call when an upload ends or is taken out: the wait message goes away with what it was waiting for. */
  function refreshWait() {
    if (S && S.waiting) renderError();
  }

  function renderError() {
    if (!S || !S.el) return;
    var box = S.el.querySelector('#gm-err');
    if (!box) return;
    var wait = S.waiting ? uploadWait() : null;
    if (!wait) S.waiting = false;
    var msg = S.err || wait;
    if (!msg) { box.hidden = true; box.textContent = ''; return; }
    box.hidden = false;
    box.innerHTML = '<span>' + esc(msg) + '</span><button type="button" class="gm-err-x" data-gm-act="clear-err" aria-label="Dismiss">×</button>';
  }

  function renderAttachments() {
    if (!S || !S.el) return;
    var box = S.el.querySelector('#gm-atts');
    if (!box) return;
    if (!S.atts.length) { box.hidden = true; box.innerHTML = ''; return; }
    box.hidden = false;
    box.innerHTML = S.atts.map(function (a, i) {
      var st = a.state === 'uploading' ? a.pct + '%' : a.state === 'error' ? (a.err || 'Failed') : '(' + fmtSize(a.size) + ')';
      return '<div class="gm-att' + (a.state === 'error' ? ' err' : '') + '" data-gm-attkey="' + esc(a.key) + '">' +
        '<span class="gm-att-nm">' + esc(a.name) + '</span>' +
        '<span class="gm-att-sz">' + esc(st) + '</span>' +
        (a.state === 'uploading' ? '<span class="gm-att-bar"><span style="width:' + a.pct + '%"></span></span>' : '') +
        (S.sending ? '' : '<button type="button" class="gm-att-x" data-gm-rmatt="' + i + '" aria-label="Remove ' + esc(a.name) + '">×</button>') +
      '</div>';
    }).join('');
  }

  function renderTrimmed() {
    if (!S || !S.el) return;
    var box = S.el.querySelector('#gm-trim-box');
    if (!box) return;
    if (!S.showTrimmed) { box.hidden = true; box.innerHTML = ''; return; }
    var ld = S.lead;
    var who = ld && ld.from ? (ld.from.name ? ld.from.name + ' <' + ld.from.email + '>' : ld.from.email) : '';
    var when = ld && ld.date ? new Date(ld.date).toLocaleString() : '';
    var snippet = ld ? window.RE.plainText(ld.body).replace(/\s+/g, ' ').trim().slice(0, 260) : '';
    var title = S.mode === 'forward'
      ? '---------- Forwarded message ---------'
      : 'On ' + when + ', ' + who + ' wrote:';
    box.innerHTML = '<div class="gm-trim-attr">' + esc(title) + '</div>' +
      (snippet ? '<blockquote class="gm-trim-q">' + esc(snippet) + (snippet.length >= 260 ? '…' : '') + '</blockquote>' : '');
    box.hidden = false;
  }

  function renderPopover() {
    if (!S || !S.el) return;
    renderModeMenu();
    var box = S.el.querySelector('#gm-pop');
    if (!box) return;
    var pop = S.popover;
    if (!pop || pop === 'mode' || S.sending) {
      box.hidden = true;
      box.innerHTML = '';
      syncToolbarState();
      return;
    }

    if (pop === 'font') {
      var curFont = currentFontLabel();
      box.className = 'gm-pop gm-pop-menu';
      box.innerHTML = FONTS.map(function (f) {
        var st = f.stack ? ' style="font-family:' + esc(f.stack) + '"' : '';
        var chk = curFont === f.label ? ICO.check : '';
        return '<button type="button" class="gm-popt" data-gm-font="' + esc(f.id) + '">' +
          '<span class="gm-pchk">' + chk + '</span><span' + st + '>' + esc(f.label) + '</span></button>';
      }).join('');
    } else if (pop === 'size') {
      var curSize = currentSizeLabel();
      box.className = 'gm-pop gm-pop-menu';
      box.innerHTML = SIZES.map(function (s) {
        var chk = curSize === s.label ? ICO.check : '';
        return '<button type="button" class="gm-popt" data-gm-size="' + esc(s.id) + '">' +
          '<span class="gm-pchk">' + chk + '</span><span style="font-size:' + s.preview + '">' + esc(s.label) + '</span></button>';
      }).join('');
    } else if (pop === 'align') {
      box.className = 'gm-pop gm-pop-align';
      box.innerHTML =
        '<button type="button" class="gm-ib" data-gm-align="justifyLeft" title="Align left (' + MOD + 'Shift+L)">' + ICO.alignLeft + '</button>' +
        '<button type="button" class="gm-ib" data-gm-align="justifyCenter" title="Align center (' + MOD + 'Shift+E)">' + ICO.alignCenter + '</button>' +
        '<button type="button" class="gm-ib" data-gm-align="justifyRight" title="Align right (' + MOD + 'Shift+R)">' + ICO.alignRight + '</button>';
    } else if (pop === 'color') {
      box.className = 'gm-pop gm-pop-color';
      box.innerHTML =
        '<div class="gm-cwrap">' +
          '<div class="gm-ccol"><div class="gm-cttl"><span>Background color</span><button type="button" class="gm-crst" data-gm-bg="">None</button></div>' +
            '<div class="gm-cgrid">' + PALETTE.map(function (c) {
              return '<button type="button" class="gm-csw" data-gm-bg="' + c + '" style="background:' + c + '" title="' + c + '"></button>';
            }).join('') + '</div></div>' +
          '<div class="gm-ccol"><div class="gm-cttl"><span>Text color</span><button type="button" class="gm-crst" data-gm-fg="">Default</button></div>' +
            '<div class="gm-cgrid">' + PALETTE.map(function (c) {
              return '<button type="button" class="gm-csw" data-gm-fg="' + c + '" style="background:' + c + '" title="' + c + '"></button>';
            }).join('') + '</div></div>' +
        '</div>';
    } else if (pop === 'link') {
      var info = currentLinkContext();
      box.className = 'gm-pop gm-pop-link';
      box.innerHTML =
        '<div class="gm-ltitle">' + (info.anchor ? 'Edit Link' : 'Insert Link') + '</div>' +
        '<label class="gm-lf"><span>Text to display</span><input id="gm-ltxt" type="text" autocomplete="off" value="' + esc(info.text) + '"></label>' +
        '<label class="gm-lf"><span>Web or email address</span><input id="gm-lurl" type="url" autocomplete="off" spellcheck="false" placeholder="https://example.com" value="' + esc(info.href) + '"></label>' +
        '<div class="gm-lacts">' +
          (info.anchor ? '<button type="button" class="gm-lbtn gm-lbtn-rm" data-gm-act="rm-link">Remove</button>' : '') +
          '<span class="gm-foot-sp"></span>' +
          '<button type="button" class="gm-lbtn" data-gm-act="close-pop">Cancel</button>' +
          '<button type="button" class="gm-lbtn gm-lbtn-ok" data-gm-act="apply-link">OK</button>' +
        '</div>';
    } else if (pop === 'emoji') {
      box.className = 'gm-pop gm-pop-emoji';
      box.innerHTML =
        '<div class="gm-em-top">' +
          '<input id="gm-em-q" class="gm-em-q" type="text" autocomplete="off" placeholder="Search emojis" value="' + esc(S.emojiQuery) + '">' +
          '<div class="gm-em-tabs">' + EMOJIS.map(function (c, idx) {
            return '<button type="button" class="gm-em-tab' + (idx === S.emojiCat && !S.emojiQuery ? ' on' : '') + '" data-gm-emcat="' + idx + '">' + esc(c.cat) + '</button>';
          }).join('') + '</div>' +
        '</div>' +
        '<div class="gm-em-grid" id="gm-em-grid">' + emojiButtonsHtml() + '</div>';
    }
    box.hidden = false;
    syncToolbarState();
    if (pop === 'link') {
      var urlIn = box.querySelector('#gm-lurl');
      if (urlIn) { urlIn.focus(); urlIn.select(); }
    } else if (pop === 'emoji') {
      var eq = box.querySelector('#gm-em-q');
      if (eq) eq.focus();
    }
  }

  function emojiButtonsHtml() {
    if (!S) return '';
    var q = low(S.emojiQuery.trim());
    var items = [];
    if (q) {
      EMOJIS.forEach(function (c) {
        c.items.forEach(function (it) {
          if (it[1].indexOf(q) !== -1) items.push(it);
        });
      });
    } else {
      items = (EMOJIS[S.emojiCat] || EMOJIS[0]).items;
    }
    if (!items.length) return '<div class="gm-em-empty">No emojis found</div>';
    return items.map(function (it) {
      return '<button type="button" class="gm-em-b" data-gm-emoji="' + esc(it[0]) + '" title="' + esc(it[1]) + '">' + it[0] + '</button>';
    }).join('');
  }

  function renderBubble() {
    if (!S || !S.el) return;
    var box = S.el.querySelector('#gm-bubble');
    if (!box) return;
    if (S.sending) { box.hidden = true; box.innerHTML = ''; return; }
    if (selectedImg && S.draftEl.contains(selectedImg)) {
      var w = selectedImg.getAttribute('width') || '';
      box.innerHTML =
        '<button type="button" class="gm-bbtn' + (w === '260' ? ' on' : '') + '" data-gm-imgsize="260">Small</button>' +
        '<span class="gm-bsep">|</span>' +
        '<button type="button" class="gm-bbtn' + (w === '520' ? ' on' : '') + '" data-gm-imgsize="520">Best fit</button>' +
        '<span class="gm-bsep">|</span>' +
        '<button type="button" class="gm-bbtn' + (!w ? ' on' : '') + '" data-gm-imgsize="full">Original size</button>' +
        '<span class="gm-bsep">|</span>' +
        '<button type="button" class="gm-bbtn" data-gm-act="rm-img">Remove</button>';
      box.hidden = false;
      return;
    }
    if (activeLink && S.draftEl.contains(activeLink)) {
      var href = activeLink.getAttribute('href') || '';
      box.innerHTML =
        '<span class="gm-blbl">Go to link:</span>' +
        '<a class="gm-blink" href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">' + esc(href) + '</a>' +
        '<span class="gm-bsep">|</span>' +
        '<button type="button" class="gm-bbtn" data-gm-pop="link">Change</button>' +
        '<span class="gm-bsep">|</span>' +
        '<button type="button" class="gm-bbtn" data-gm-act="rm-link">Remove</button>';
      box.hidden = false;
      return;
    }
    box.hidden = true;
    box.innerHTML = '';
  }

  // ───────── contact autocomplete ─────────

  function matchContacts(query) {
    var q = low(String(query || '').trim());
    if (!q || !contactsCache || !contactsCache.length) return [];
    var excl = {};
    S.to.concat(S.cc).forEach(function (p) { if (p && p.email) excl[low(p.email)] = true; });
    var out = [];
    for (var i = 0; i < contactsCache.length && out.length < 6; i++) {
      var c = contactsCache[i];
      if (!c.email || excl[low(c.email)]) continue;
      var el = low(c.email);
      var words = low(c.name || '').split(/\s+/);
      if (el.indexOf(q) === 0 || words.some(function (w) { return w.indexOf(q) === 0; })) out.push(c);
    }
    return out;
  }

  function recipInputCtx(inputId) {
    if (!S) return null;
    if (inputId === 'gm-to') return { list: S.to, textKey: 'toText', sugsId: 'gm-sugs-to', inputId: 'gm-to' };
    if (inputId === 'gm-cc') return { list: S.cc, textKey: 'ccText', sugsId: 'gm-sugs-cc', inputId: 'gm-cc' };
    return null;
  }

  function currentSuggestions(ctx) {
    if (!ctx || S.sugClosed) return [];
    var inp = S.el && S.el.querySelector('#' + ctx.inputId);
    var val = inp ? inp.value : S[ctx.textKey];
    return matchContacts(val);
  }

  function renderSugs() {
    if (!S || !S.el) return;
    var sTo = S.el.querySelector('#gm-sugs-to'), sCc = S.el.querySelector('#gm-sugs-cc');
    if (sTo) { sTo.hidden = true; sTo.innerHTML = ''; }
    if (sCc) { sCc.hidden = true; sCc.innerHTML = ''; }
    var active = document.activeElement;
    var ctx = active && recipInputCtx(active.id);
    if (!ctx) return;
    var box = S.el.querySelector('#' + ctx.sugsId);
    if (!box) return;
    var matches = currentSuggestions(ctx);
    if (!matches.length) return;
    S.sugIdx = Math.max(0, Math.min(S.sugIdx || 0, matches.length - 1));
    box.innerHTML = matches.map(function (c, i) {
      var hasName = c.name && low(c.name) !== low(c.email);
      return '<button type="button" class="gm-sug' + (i === S.sugIdx ? ' on' : '') + '" data-gm-sug="' + ctx.inputId + ':' + i + '">' +
        '<span class="gm-pav" style="background:' + avatarColor(c.email || c.name) + '">' + esc(avatarInitial(c)) + '</span>' +
        '<span class="gm-sug-txt"><span class="gm-sug-n">' + esc(hasName ? c.name : c.email) + '</span>' +
        (hasName ? '<span class="gm-sug-e">' + esc(c.email) + '</span>' : '') + '</span></button>';
    }).join('');
    box.hidden = false;
  }

  function pickSuggestion(inputId, idx) {
    var ctx = recipInputCtx(inputId);
    if (!ctx) return;
    var matches = currentSuggestions(ctx);
    var picked = matches[idx];
    if (!picked) return;
    addUniquePerson(ctx.list, picked);
    S[ctx.textKey] = '';
    S.sugIdx = 0; S.sugClosed = false; S.editedRecips = true; S.err = null;
    renderRecipients();
    renderError();
    var inp = S.el && S.el.querySelector('#' + ctx.inputId);
    if (inp) inp.focus();
  }

  function commitRecipientInput(ctx) {
    var inp = S.el && S.el.querySelector('#' + ctx.inputId);
    var raw = inp ? inp.value : S[ctx.textKey];
    var trimmed = String(raw || '').trim();
    if (!trimmed) return 'empty';
    var matches = currentSuggestions(ctx);
    if (matches.length) {
      pickSuggestion(ctx.inputId, Math.max(0, Math.min(S.sugIdx || 0, matches.length - 1)));
      return 'added';
    }
    var p = parsePersonInput(trimmed);
    if (p) {
      addUniquePerson(ctx.list, p);
      S[ctx.textKey] = '';
      S.sugIdx = 0; S.sugClosed = false; S.editedRecips = true; S.err = null;
      renderRecipients();
      renderError();
      var nextIn = S.el && S.el.querySelector('#' + ctx.inputId);
      if (nextIn) nextIn.focus();
      return 'added';
    }
    S.err = 'Enter a valid email address, or pick a contact from the list.';
    renderError();
    return 'invalid';
  }

  // ───────── selection & formatting commands ─────────

  function selectionInsideDraft() {
    if (!S || !S.draftEl) return null;
    var sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return null;
    var r = sel.getRangeAt(0);
    return S.draftEl.contains(r.commonAncestorContainer) ? r : null;
  }

  function saveRange() {
    var r = selectionInsideDraft();
    if (r) savedRange = r.cloneRange();
  }

  function restoreRange(range) {
    var target = range || savedRange;
    if (!S || !S.draftEl) return false;
    S.draftEl.focus();
    if (target && S.draftEl.contains(target.startContainer) && S.draftEl.contains(target.endContainer)) {
      var sel = window.getSelection();
      if (sel) { sel.removeAllRanges(); sel.addRange(target); }
      return true;
    }
    return false;
  }

  function placeCaretAtEnd(el) {
    el.focus();
    var sel = window.getSelection();
    if (!sel) return;
    var r = document.createRange();
    r.selectNodeContents(el);
    r.collapse(false);
    sel.removeAllRanges();
    sel.addRange(r);
  }

  function ancestorTag(node, tagName) {
    if (!S || !S.draftEl) return null;
    var cur = node && node.nodeType === 3 ? node.parentNode : node;
    while (cur && cur !== S.draftEl) {
      if (cur.nodeType === 1 && cur.tagName === tagName) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  function explicitStyleUp(el, prop) {
    var cur = el;
    while (cur && cur !== S.draftEl) {
      if (cur.nodeType === 1 && cur.style && cur.style[prop]) return cur.style[prop];
      cur = cur.parentNode;
    }
    return '';
  }

  function currentFontLabel() {
    var r = selectionInsideDraft() || savedRange;
    if (!r) return 'Sans Serif';
    var el = r.startContainer.nodeType === 3 ? r.startContainer.parentElement : r.startContainer;
    if (!el || !S.draftEl.contains(el)) return 'Sans Serif';
    var ff = explicitStyleUp(el, 'fontFamily').toLowerCase();
    if (!ff) return 'Sans Serif';
    for (var i = 1; i < FONTS.length; i++) {
      var first = FONTS[i].stack.split(',')[0].replace(/["']/g, '').trim().toLowerCase();
      if (ff.indexOf(first) !== -1) return FONTS[i].label;
    }
    if (ff.indexOf('mono') !== -1 || ff.indexOf('courier') !== -1) return 'Fixed Width';
    if (ff.indexOf('serif') !== -1 && ff.indexOf('sans') === -1) return 'Serif';
    return 'Sans Serif';
  }

  function currentSizeLabel() {
    var r = selectionInsideDraft() || savedRange;
    if (!r) return 'Normal';
    var el = r.startContainer.nodeType === 3 ? r.startContainer.parentElement : r.startContainer;
    if (!el || !S.draftEl.contains(el)) return 'Normal';
    var fs = explicitStyleUp(el, 'fontSize').toLowerCase();
    if (!fs || fs === 'medium') return 'Normal';
    if (fs === 'xx-small' || fs === 'x-small' || fs === 'small') return 'Small';
    if (fs === 'large') return 'Large';
    if (fs === 'x-large' || fs === 'xx-large') return 'Huge';
    var px = parseFloat(fs);
    if (!isNaN(px)) {
      if (px <= 12) return 'Small';
      if (px >= 24) return 'Huge';
      if (px >= 17) return 'Large';
    }
    return 'Normal';
  }

  function currentLinkContext() {
    var r = selectionInsideDraft() || savedRange;
    var anchor = r ? ancestorTag(r.commonAncestorContainer, 'A') : null;
    if (anchor) return { anchor: anchor, href: anchor.getAttribute('href') || '', text: anchor.textContent || '' };
    var txt = r ? r.toString() : '';
    var href = /^(https?:\/\/|mailto:)/i.test(txt.trim()) ? txt.trim() : '';
    return { anchor: null, href: href, text: txt };
  }

  function syncToolbarState() {
    if (!S || !S.el) return;
    var r = selectionInsideDraft();
    if (r) {
      var link = ancestorTag(r.commonAncestorContainer, 'A');
      if (link !== activeLink) {
        activeLink = link;
        renderBubble();
      }
    }
    var fmt = S.el.querySelector('#gm-fmt');
    if (fmt) fmt.hidden = !S.showBar;
    var fbtn = S.el.querySelector('#gm-fmt-btn');
    if (fbtn) fbtn.classList.toggle('on', S.showBar);
    if (!fmt || !S.showBar) return;

    ['bold', 'italic', 'underline', 'strikeThrough', 'insertOrderedList', 'insertUnorderedList'].forEach(function (c) {
      var btn = fmt.querySelector('[data-gm-cmd="' + c + '"]');
      if (!btn) return;
      var on = false;
      try { on = r ? document.queryCommandState(c) : false; } catch (_) {}
      btn.classList.toggle('on', !!on);
    });
    var qBtn = fmt.querySelector('[data-gm-cmd="quote"]');
    if (qBtn) qBtn.classList.toggle('on', !!(r && ancestorTag(r.commonAncestorContainer, 'BLOCKQUOTE')));

    var popBtns = S.el.querySelectorAll('[data-gm-pop]');
    for (var i = 0; i < popBtns.length; i++) {
      popBtns[i].classList.toggle('on', popBtns[i].dataset.gmPop === S.popover);
    }

    var fontLbl = S.el.querySelector('#gm-font-lbl');
    if (fontLbl) fontLbl.textContent = currentFontLabel();

    var colInd = S.el.querySelector('#gm-col-ind');
    if (colInd && r) {
      var el = r.startContainer.nodeType === 3 ? r.startContainer.parentElement : r.startContainer;
      if (el && S.draftEl.contains(el)) {
        colInd.style.borderBottomColor = explicitStyleUp(el, 'color') || '#202124';
      }
    }
    var alIco = S.el.querySelector('#gm-align-ico');
    if (alIco && r) {
      var ico = ICO.alignLeft;
      try {
        if (document.queryCommandState('justifyCenter')) ico = ICO.alignCenter;
        else if (document.queryCommandState('justifyRight')) ico = ICO.alignRight;
      } catch (_) {}
      alIco.innerHTML = ico;
    }
  }

  function styleCss(on) { try { document.execCommand('styleWithCSS', false, on); } catch (_) {} }

  function ensureDraftFocus() {
    if (!selectionInsideDraft()) restoreRange();
    if (!selectionInsideDraft()) placeCaretAtEnd(S.draftEl);
  }

  function execCmd(cmd) {
    if (!S || S.sending) return;
    ensureDraftFocus();
    S.popover = null;
    if (cmd === 'quote') toggleBlockquote();
    else if (cmd === 'clear') clearFormatting();
    else {
      styleCss(false);
      document.execCommand(cmd, false, null);
    }
    renderPopover();
    updatePlaceholder();
    syncToolbarState();
  }

  function applyFont(fontId) {
    if (!S || S.sending) return;
    ensureDraftFocus();
    var entry = FONTS.filter(function (f) { return f.id === fontId; })[0] || FONTS[0];
    styleCss(true);
    if (!entry.stack) {
      document.execCommand('fontName', false, FONT_SENTINEL);
      stripStyleSentinel('fontFamily', FONT_SENTINEL, 'face');
    } else {
      document.execCommand('fontName', false, entry.stack);
    }
    S.popover = null;
    renderPopover();
    updatePlaceholder();
  }

  function applySize(sizeId) {
    if (!S || S.sending) return;
    ensureDraftFocus();
    var entry = SIZES.filter(function (s) { return s.id === sizeId; })[0] || SIZES[1];
    styleCss(true);
    document.execCommand('fontSize', false, entry.cmd);
    if (!entry.css) {
      var nodes = S.draftEl.querySelectorAll('[style*="font-size"], font[size]');
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        if (el.tagName === 'FONT' && el.getAttribute('size') === '3') el.removeAttribute('size');
        if (el.style && el.style.fontSize === 'medium') el.style.fontSize = '';
        cleanupEmptySpan(el);
      }
    }
    S.popover = null;
    renderPopover();
    updatePlaceholder();
  }

  function applyTextColor(color) {
    if (!S || S.sending) return;
    ensureDraftFocus();
    styleCss(true);
    if (!color) {
      document.execCommand('foreColor', false, COLOR_SENTINEL_HEX);
      stripColorSentinel();
    } else {
      document.execCommand('foreColor', false, color);
    }
    S.popover = null;
    renderPopover();
    updatePlaceholder();
  }

  function applyBgColor(color) {
    if (!S || S.sending) return;
    ensureDraftFocus();
    styleCss(true);
    var val = color || 'transparent';
    var ok = false;
    try { ok = document.execCommand('hiliteColor', false, val); } catch (_) {}
    if (!ok) { try { document.execCommand('backColor', false, val); } catch (_) {} }
    if (!color) {
      var nodes = S.draftEl.querySelectorAll('[style*="background"]');
      for (var i = 0; i < nodes.length; i++) {
        var bg = nodes[i].style.backgroundColor;
        if (bg === 'transparent' || bg === 'rgba(0, 0, 0, 0)') {
          nodes[i].style.backgroundColor = '';
          cleanupEmptySpan(nodes[i]);
        }
      }
    }
    S.popover = null;
    renderPopover();
    updatePlaceholder();
  }

  function applyAlign(cmd) {
    if (!S || S.sending) return;
    ensureDraftFocus();
    styleCss(true);
    document.execCommand(cmd, false, null);
    S.popover = null;
    renderPopover();
    updatePlaceholder();
  }

  function stripStyleSentinel(cssProp, sentinel, legacyAttr) {
    var nodes = S.draftEl.querySelectorAll('span, font');
    var lowSent = sentinel.toLowerCase();
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (el.tagName === 'FONT' && legacyAttr && (el.getAttribute(legacyAttr) || '').toLowerCase().indexOf(lowSent) !== -1) el.removeAttribute(legacyAttr);
      if (el.style && (el.style[cssProp] || '').toLowerCase().indexOf(lowSent) !== -1) el.style[cssProp] = '';
      cleanupEmptySpan(el);
    }
  }

  function stripColorSentinel() {
    var nodes = S.draftEl.querySelectorAll('span, font');
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (el.tagName === 'FONT' && (el.getAttribute('color') || '').toLowerCase() === COLOR_SENTINEL_HEX) el.removeAttribute('color');
      if (el.style && (el.style.color === COLOR_SENTINEL || el.style.color === COLOR_SENTINEL_HEX)) el.style.color = '';
      cleanupEmptySpan(el);
    }
  }

  function cleanupEmptySpan(el) {
    if (!el || !el.parentNode) return;
    if (el.getAttribute('style') !== null && el.getAttribute('style').trim() === '') el.removeAttribute('style');
    if ((el.tagName === 'SPAN' || el.tagName === 'FONT') && el.attributes.length === 0) {
      while (el.firstChild) el.parentNode.insertBefore(el.firstChild, el);
      el.parentNode.removeChild(el);
    }
  }

  function toggleBlockquote() {
    var r = selectionInsideDraft();
    var bq = r ? ancestorTag(r.commonAncestorContainer, 'BLOCKQUOTE') : null;
    if (bq) {
      var frag = document.createDocumentFragment();
      while (bq.firstChild) frag.appendChild(bq.firstChild);
      bq.parentNode.replaceChild(frag, bq);
    } else {
      document.execCommand('formatBlock', false, 'blockquote');
    }
  }

  function clearFormatting() {
    document.execCommand('removeFormat', false, null);
    var r = selectionInsideDraft();
    if (!r) return;
    var cur = r.commonAncestorContainer;
    if (cur.nodeType === 3) cur = cur.parentNode;
    while (cur && cur !== S.draftEl) {
      if (cur.nodeType === 1 && (/^H[1-6]$/.test(cur.tagName) || cur.tagName === 'BLOCKQUOTE')) {
        document.execCommand('formatBlock', false, 'div');
        break;
      }
      cur = cur.parentNode;
    }
  }

  function insertEmoji(ch) {
    if (!S || S.sending) return;
    ensureDraftFocus();
    document.execCommand('insertText', false, ch);
    S.popover = null;
    renderPopover();
    updatePlaceholder();
  }

  // ───────── links ─────────

  function normalizeLinkUrl(raw) {
    var s = String(raw || '').trim();
    if (!s) return null;
    if (/^(https?:|mailto:)/i.test(s)) return s;
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)) return 'mailto:' + s;
    if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return null;
    return 'https://' + s;
  }

  function applyLink() {
    if (!S || !S.el) return;
    var urlEl = S.el.querySelector('#gm-lurl');
    var txtEl = S.el.querySelector('#gm-ltxt');
    if (!urlEl) return;
    var href = normalizeLinkUrl(urlEl.value);
    if (!href) {
      S.err = 'Enter a valid web address (https://...) or email address.';
      renderError();
      urlEl.focus();
      return;
    }
    S.err = null;
    renderError();
    var label = txtEl ? txtEl.value.trim() : '';
    var info = currentLinkContext();
    if (info.anchor && S.draftEl.contains(info.anchor)) {
      info.anchor.setAttribute('href', href);
      if (label) info.anchor.textContent = label;
      S.popover = null;
      restoreRange();
      renderPopover();
      renderBubble();
      updatePlaceholder();
      return;
    }
    ensureDraftFocus();
    var r = selectionInsideDraft();
    var chosen = label || (r && r.toString().trim()) || href;
    document.execCommand('insertHTML', false, '<a href="' + esc(href) + '">' + esc(chosen) + '</a>');
    S.popover = null;
    renderPopover();
    renderBubble();
    updatePlaceholder();
  }

  function removeLink() {
    var r = selectionInsideDraft() || savedRange;
    var anchor = activeLink || (r ? ancestorTag(r.commonAncestorContainer, 'A') : null);
    if (anchor && S && S.draftEl.contains(anchor)) {
      var sel = window.getSelection();
      var range = document.createRange();
      range.selectNodeContents(anchor);
      if (sel) { sel.removeAllRanges(); sel.addRange(range); }
      document.execCommand('unlink', false, null);
    }
    activeLink = null;
    if (S) S.popover = null;
    renderPopover();
    renderBubble();
    updatePlaceholder();
  }

  // ───────── inline images & attachments ─────────

  function normalizeImageFile(file) {
    var type = (file.type || '').split(';')[0].trim().toLowerCase();
    if (ALLOWED_IMAGE_TYPES[type]) {
      if (file.name) return Promise.resolve(file);
      return Promise.resolve(new File([file], 'image.' + ALLOWED_IMAGE_TYPES[type], { type: type }));
    }
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        var canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth || img.width;
        canvas.height = img.naturalHeight || img.height;
        var ctx = canvas.getContext('2d');
        if (!ctx) { reject(new Error('Could not convert the pasted image.')); return; }
        ctx.drawImage(img, 0, 0);
        canvas.toBlob(function (blob) {
          if (!blob) { reject(new Error('Could not convert the pasted image.')); return; }
          resolve(new File([blob], 'image.png', { type: 'image/png' }));
        }, 'image/png');
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error('Unsupported image format. Use PNG, JPEG, GIF or WebP.'));
      };
      img.src = url;
    });
  }

  function insertImageFiles(fileList) {
    if (!S || S.sending) return;
    ensureDraftFocus();
    [].slice.call(fileList).forEach(function (file) { insertOneImageFile(file); });
  }

  function insertOneImageFile(rawFile, replaceImg) {
    if (!S) return;
    var curS = S;
    var img = replaceImg || document.createElement('img');
    var blobUrl = URL.createObjectURL(rawFile);
    img.src = blobUrl;
    img.alt = '';
    img.dataset.uploading = '1';
    img.style.maxWidth = '100%';
    img.style.height = 'auto';

    if (!replaceImg) {
      var r = selectionInsideDraft();
      if (!r) { placeCaretAtEnd(curS.draftEl); r = selectionInsideDraft(); }
      if (r) {
        r.deleteContents();
        r.insertNode(img);
        var after = document.createRange();
        after.setStartAfter(img);
        after.collapse(true);
        var sel = window.getSelection();
        if (sel) { sel.removeAllRanges(); sel.addRange(after); }
      } else {
        curS.draftEl.appendChild(img);
      }
    }
    updatePlaceholder();

    normalizeImageFile(rawFile).then(function (file) {
      if (S !== curS) { URL.revokeObjectURL(blobUrl); return; }
      var up = window.RE.upload(file);
      curS.inFlightInline.push(up);
      return up.promise.then(function (res) {
        var idx = curS.inFlightInline.indexOf(up);
        if (idx !== -1) curS.inFlightInline.splice(idx, 1);
        URL.revokeObjectURL(blobUrl);
        curS.createdInline[res.id] = true;
        if (!curS.draftEl.contains(img)) return;
        img.src = '/api/uploads/' + encodeURIComponent(res.id);
        delete img.dataset.uploading;
        updatePlaceholder();
        refreshWait();
      }, function (err) {
        var idx = curS.inFlightInline.indexOf(up);
        if (idx !== -1) curS.inFlightInline.splice(idx, 1);
        URL.revokeObjectURL(blobUrl);
        if (!curS.draftEl.contains(img)) return;
        replaceWithImgError(img, err && err.message ? err.message : 'Could not upload image.');
        updatePlaceholder();
        refreshWait();
      });
    }, function (err) {
      URL.revokeObjectURL(blobUrl);
      if (curS.draftEl && curS.draftEl.contains(img)) {
        replaceWithImgError(img, err && err.message ? err.message : 'Unsupported image.');
        updatePlaceholder();
        refreshWait();
      }
    });
  }

  function replaceWithImgError(img, msg) {
    var span = document.createElement('span');
    span.className = 'gm-img-err';
    span.contentEditable = 'false';
    span.innerHTML = '<span>' + esc(msg) + '</span><button type="button" data-gm-rmerr="1" aria-label="Remove">×</button>';
    if (img.parentNode) img.parentNode.replaceChild(span, img);
  }

  function selectImage(img) {
    clearSelectedImage();
    if (!S || !img || !S.draftEl.contains(img)) return;
    selectedImg = img;
    img.classList.add('gm-img-sel');
    S.popover = null;
    renderPopover();
    renderBubble();
  }

  function clearSelectedImage() {
    if (selectedImg) {
      selectedImg.classList.remove('gm-img-sel');
      selectedImg = null;
      renderBubble();
    }
  }

  function resizeSelectedImage(size) {
    if (!selectedImg || !S || !S.draftEl.contains(selectedImg)) return;
    if (size === 'full') {
      selectedImg.removeAttribute('width');
      selectedImg.removeAttribute('height');
      selectedImg.style.width = '';
      selectedImg.style.maxWidth = '100%';
      selectedImg.style.height = 'auto';
    } else {
      selectedImg.setAttribute('width', size);
      selectedImg.removeAttribute('height');
      selectedImg.style.width = size + 'px';
      selectedImg.style.maxWidth = '100%';
      selectedImg.style.height = 'auto';
    }
    renderBubble();
  }

  function removeSelectedImage() {
    if (!selectedImg || !S || !S.draftEl.contains(selectedImg)) return;
    if (selectedImg.parentNode) selectedImg.parentNode.removeChild(selectedImg);
    selectedImg = null;
    renderBubble();
    updatePlaceholder();
  }

  function addAttachments(fileList) {
    if (!S || S.sending || !fileList || !fileList.length) return;
    var curS = S;
    S.err = null;
    renderError();
    [].slice.call(fileList).forEach(function (file) {
      var item = { key: 'ga' + (++attSeq), id: null, name: file.name || 'attachment', size: file.size || 0, state: 'uploading', pct: 0, err: null, abort: null };
      curS.atts.push(item);
      var up = window.RE.upload(file, function (pct) {
        item.pct = pct;
        if (S !== curS || !S.el) return;
        var el = S.el.querySelector('[data-gm-attkey="' + item.key + '"]');
        if (!el) return;
        var sz = el.querySelector('.gm-att-sz'), bar = el.querySelector('.gm-att-bar span');
        if (sz) sz.textContent = pct + '%';
        if (bar) bar.style.width = pct + '%';
      });
      item.abort = up.abort;
      up.promise.then(function (res) {
        item.id = res.id; item.name = res.name || item.name; item.size = res.size || item.size;
        item.state = 'ready'; item.abort = null;
        if (S === curS) { renderAttachments(); refreshWait(); }
      }, function (err) {
        if (item.state === 'removed') return;
        item.state = 'error'; item.err = err && err.message ? err.message : 'Upload failed'; item.abort = null;
        if (S === curS) { renderAttachments(); refreshWait(); }
      });
    });
    renderAttachments();
  }

  function removeAttachment(i) {
    if (!S || !S.atts[i]) return;
    var item = S.atts.splice(i, 1)[0];
    item.state = 'removed';
    if (item.abort) item.abort();
    else if (item.id) window.RE.deleteUpload(item.id).catch(function () {});
    renderAttachments();
    refreshWait();
  }

  // ───────── paste handling ─────────

  function dataUrlToFile(dataUrl) {
    var m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl);
    if (!m) return null;
    var type = m[1].toLowerCase();
    var bin = atob(m[2].replace(/\s+/g, ''));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], 'pasted.' + (ALLOWED_IMAGE_TYPES[type] || 'png'), { type: type });
  }

  var PASTE_KEEP = {
    DIV: 1, P: 1, BR: 1, HR: 1, BLOCKQUOTE: 1, PRE: 1, CODE: 1,
    H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1,
    SPAN: 1, B: 1, STRONG: 1, I: 1, EM: 1, U: 1, S: 1, STRIKE: 1, DEL: 1, SUB: 1, SUP: 1,
    UL: 1, OL: 1, LI: 1, A: 1, IMG: 1,
    TABLE: 1, THEAD: 1, TBODY: 1, TFOOT: 1, TR: 1, TH: 1, TD: 1
  };
  var PASTE_DROP = {
    SCRIPT: 1, STYLE: 1, META: 1, LINK: 1, TITLE: 1, HEAD: 1, IFRAME: 1, OBJECT: 1, EMBED: 1,
    SVG: 1, MATH: 1, FORM: 1, INPUT: 1, BUTTON: 1, TEXTAREA: 1, SELECT: 1, NOSCRIPT: 1, TEMPLATE: 1
  };
  var PASTE_PROPS = [
    'font-family', 'font-size', 'font-weight', 'font-style', 'text-decoration', 'text-decoration-line',
    'color', 'background-color', 'text-align', 'vertical-align', 'white-space',
    'border', 'border-left', 'border-right', 'border-top', 'border-bottom', 'border-collapse',
    'padding', 'padding-left', 'padding-right', 'padding-top', 'padding-bottom',
    'margin-left', 'margin-right', 'width', 'max-width'
  ];

  function isBoilerplateBg(val) {
    var v = val.replace(/\s+/g, '').toLowerCase();
    return v === 'transparent' || v === 'white' || v === '#fff' || v === '#ffffff' ||
      v === 'rgb(255,255,255)' || v === 'rgba(0,0,0,0)' || v === 'rgba(255,255,255,0)' || v === 'rgba(255,255,255,1)';
  }

  function sanitizePastedNode(node, dataUploads) {
    if (node.nodeType === 3) return document.createTextNode(node.nodeValue);
    if (node.nodeType !== 1) return null;
    var tag = node.tagName.toUpperCase();
    if (PASTE_DROP[tag]) return null;
    if (!PASTE_KEEP[tag]) {
      var frag = document.createDocumentFragment();
      for (var i = 0; i < node.childNodes.length; i++) {
        var c = sanitizePastedNode(node.childNodes[i], dataUploads);
        if (c) frag.appendChild(c);
      }
      return frag;
    }
    if (tag === 'IMG') {
      var src = (node.getAttribute('src') || '').trim();
      if (/^data:image\//i.test(src)) {
        var file = dataUrlToFile(src);
        if (!file) return null;
        var token = 'pimg_' + dataUploads.length;
        dataUploads.push({ token: token, file: file });
        var ph = document.createElement('img');
        ph.setAttribute('data-pending-paste', token);
        ph.alt = node.getAttribute('alt') || '';
        ph.style.maxWidth = '100%';
        ph.style.height = 'auto';
        return ph;
      }
      if (!/^https?:\/\//i.test(src) && !/^\/api\/uploads\/[A-Za-z0-9_-]{1,128}$/.test(src)) return null;
      var img = document.createElement('img');
      img.src = src;
      img.alt = (node.getAttribute('alt') || '').slice(0, 500);
      img.style.maxWidth = '100%';
      img.style.height = 'auto';
      var w = node.getAttribute('width');
      if (w && /^\d{1,4}$/.test(w)) { img.setAttribute('width', w); img.style.width = w + 'px'; }
      return img;
    }
    if (tag === 'A') {
      var href = normalizeLinkUrl(node.getAttribute('href'));
      if (!href) {
        var aFrag = document.createDocumentFragment();
        for (var k = 0; k < node.childNodes.length; k++) {
          var ac = sanitizePastedNode(node.childNodes[k], dataUploads);
          if (ac) aFrag.appendChild(ac);
        }
        return aFrag;
      }
      var a = document.createElement('a');
      a.setAttribute('href', href);
      for (var m = 0; m < node.childNodes.length; m++) {
        var mc = sanitizePastedNode(node.childNodes[m], dataUploads);
        if (mc) a.appendChild(mc);
      }
      return a;
    }
    var out = document.createElement(tag.toLowerCase());
    if (node.style && node.style.length) {
      for (var s = 0; s < PASTE_PROPS.length; s++) {
        var prop = PASTE_PROPS[s];
        var val = node.style.getPropertyValue(prop).trim();
        if (!val || /url\s*\(|expression\s*\(|javascript:/i.test(val)) continue;
        if (prop === 'background-color' && isBoilerplateBg(val)) continue;
        if (prop === 'font-weight' && (val === '400' || val === 'normal')) continue;
        if (prop === 'font-style' && val === 'normal') continue;
        out.style.setProperty(prop, val);
      }
    }
    if (tag === 'TD' || tag === 'TH') {
      var cs = node.getAttribute('colspan'), rs = node.getAttribute('rowspan');
      if (cs && /^\d{1,3}$/.test(cs)) out.setAttribute('colspan', cs);
      if (rs && /^\d{1,3}$/.test(rs)) out.setAttribute('rowspan', rs);
    }
    for (var j = 0; j < node.childNodes.length; j++) {
      var child = sanitizePastedNode(node.childNodes[j], dataUploads);
      if (child) out.appendChild(child);
    }
    if (tag === 'SPAN' && out.attributes.length === 0) {
      var sFrag = document.createDocumentFragment();
      while (out.firstChild) sFrag.appendChild(out.firstChild);
      return sFrag;
    }
    return out;
  }

  function handlePaste(e) {
    if (!S || S.sending) return;
    var cd = e.clipboardData;
    if (!cd) return;
    var imgFiles = [];
    if (cd.items) {
      for (var i = 0; i < cd.items.length; i++) {
        var it = cd.items[i];
        if (it.kind === 'file' && it.type && it.type.indexOf('image/') === 0) {
          var f = it.getAsFile();
          if (f) imgFiles.push(f);
        }
      }
    }
    var html = cd.getData('text/html');
    var plain = cd.getData('text/plain');
    if (imgFiles.length) {
      var htmlHasText = false;
      if (html) {
        var probe = new DOMParser().parseFromString(html, 'text/html');
        htmlHasText = !!(probe.body && probe.body.textContent && probe.body.textContent.trim());
      }
      if (!htmlHasText) {
        e.preventDefault();
        insertImageFiles(imgFiles);
        return;
      }
    }
    if (html) {
      e.preventDefault();
      var doc = new DOMParser().parseFromString(html, 'text/html');
      var dataUploads = [];
      var wrap = document.createElement('div');
      for (var j = 0; j < doc.body.childNodes.length; j++) {
        var clean = sanitizePastedNode(doc.body.childNodes[j], dataUploads);
        if (clean) wrap.appendChild(clean);
      }
      document.execCommand('insertHTML', false, wrap.innerHTML);
      dataUploads.forEach(function (u) {
        var target = S.draftEl.querySelector('img[data-pending-paste="' + u.token + '"]');
        if (target) {
          target.removeAttribute('data-pending-paste');
          insertOneImageFile(u.file, target);
        }
      });
      updatePlaceholder();
      syncToolbarState();
      return;
    }
    if (plain !== '') {
      e.preventDefault();
      document.execCommand('insertHTML', false, esc(plain.replace(/\r\n?/g, '\n')).replace(/\n/g, '<br>'));
      updatePlaceholder();
      syncToolbarState();
    }
  }

  // ───────── reading & sending ─────────

  function readDraftState() {
    if (!S || !S.draftEl) return { html: '', text: '', empty: true, failed: 0, usedInlineIds: [] };
    var el = S.draftEl;
    var failed = el.querySelectorAll('.gm-img-err').length;
    var clone = el.cloneNode(true);
    var tr = clone.querySelectorAll('.gm-img-err, img[data-uploading]');
    for (var i = 0; i < tr.length; i++) if (tr[i].parentNode) tr[i].parentNode.removeChild(tr[i]);
    var imgs = clone.querySelectorAll('img');
    var usedInlineIds = [];
    for (var j = 0; j < imgs.length; j++) {
      imgs[j].classList.remove('gm-img-sel');
      if (imgs[j].getAttribute('class') === '') imgs[j].removeAttribute('class');
      var src = imgs[j].getAttribute('src') || '';
      if (src.indexOf('/api/uploads/') === 0) {
        var uid = src.slice('/api/uploads/'.length);
        if (uid && usedInlineIds.indexOf(uid) === -1) usedInlineIds.push(uid);
      }
    }
    var text = (el.innerText || el.textContent || '').replace(/\u00A0/g, ' ').trim();
    var hasImg = clone.querySelector('img') !== null;
    return { html: clone.innerHTML, text: text, empty: text === '' && !hasImg, failed: failed, usedInlineIds: usedInlineIds };
  }

  function setSendingUi(on) {
    if (!S || !S.el) return;
    S.sending = on;
    var btn = S.el.querySelector('#gm-send');
    if (btn) { btn.disabled = on; btn.textContent = on ? 'Sending…' : 'Send'; }
    if (S.draftEl) S.draftEl.setAttribute('contenteditable', on ? 'false' : 'true');
    S.el.classList.toggle('gm-sending', on);
    if (on) { S.popover = null; clearSelectedImage(); renderPopover(); }
    if (S.onStateChange) S.onStateChange();
  }

  function sendNow() {
    if (!S || S.sending) return;
    // Commit any typed text in To/Cc inputs first
    var badRecipient = ['gm-to', 'gm-cc'].some(function (id) {
      var inp = S.el.querySelector('#' + id);
      return !!(inp && inp.value.trim()) && commitRecipientInput(recipInputCtx(id)) === 'invalid';
    });
    if (badRecipient) return;
    if (!S.to.length) {
      S.err = 'Please specify at least one recipient.';
      renderError();
      var toIn = S.el.querySelector('#gm-to');
      if (toIn) toIn.focus();
      return;
    }
    var st = readDraftState();
    if (uploadWait()) { S.err = null; S.waiting = true; renderError(); return; }
    if (st.failed) { S.err = 'Remove the failed image before sending.'; renderError(); return; }
    if (S.atts.some(function (a) { return a.state === 'error'; })) { S.err = 'Remove the failed attachment before sending.'; renderError(); return; }
    if (S.mode !== 'forward' && st.empty) {
      S.err = 'Write your reply before sending.';
      renderError();
      S.draftEl.focus();
      return;
    }

    S.err = null;
    renderError();
    setSendingUi(true);
    var curS = S;
    var payload = {
      html: st.empty ? '' : st.html,
      to: clonePeople(S.to),
      cc: clonePeople(S.cc),
      attachments: S.atts.map(function (a) { return a.id; })
    };
    var req = S.mode === 'forward'
      ? window.RE.forward(S.thread.id, payload)
      : window.RE.reply(S.thread.id, payload);

    req.then(function () {
      cleanupInlineUploads(curS.createdInline, st.usedInlineIds);
      delete drafts[curS.thread.id];
      var info = { mode: curS.mode, threadId: curS.thread.id, to: payload.to, subject: curS.thread.subject || '', accountId: curS.thread.accountId, text: st.text };
      var onSent = curS.onSent;
      if (S === curS) {
        if (S.host) S.host.innerHTML = '';
        S = null; savedRange = null; selectedImg = null; activeLink = null;
      }
      if (onSent) onSent(info);
    }, function (err) {
      if (S !== curS) return;
      setSendingUi(false);
      S.err = err && err.message ? err.message : 'Could not send.';
      renderError();
    });
  }

  // ───────── events inside the Gmail card ─────────

  function bindCardEvents(card) {
    // Prevent toolbar buttons from stealing selection from #gm-draft
    card.addEventListener('mousedown', function (e) {
      if (e.target && e.target.closest && e.target.closest('button')) e.preventDefault();
    });

    card.addEventListener('click', function (e) {
      if (!S || !e.target || !e.target.closest) return;
      var el;
      if ((el = e.target.closest('[data-gm-cmd]'))) { execCmd(el.dataset.gmCmd); return; }
      if ((el = e.target.closest('[data-gm-pop]'))) {
        var next = el.dataset.gmPop;
        if (next !== 'mode') saveRange();
        S.popover = S.popover === next ? null : next;
        renderPopover();
        return;
      }
      if ((el = e.target.closest('[data-gm-mode]'))) {
        switchMode(el.dataset.gmMode);
        return;
      }
      if ((el = e.target.closest('[data-gm-font]'))) { applyFont(el.dataset.gmFont); return; }
      if ((el = e.target.closest('[data-gm-size]'))) { applySize(el.dataset.gmSize); return; }
      if ((el = e.target.closest('[data-gm-align]'))) { applyAlign(el.dataset.gmAlign); return; }
      if ((el = e.target.closest('[data-gm-fg]'))) { applyTextColor(el.dataset.gmFg); return; }
      if ((el = e.target.closest('[data-gm-bg]'))) { applyBgColor(el.dataset.gmBg); return; }
      if ((el = e.target.closest('[data-gm-emoji]'))) { insertEmoji(el.dataset.gmEmoji); return; }
      if ((el = e.target.closest('[data-gm-emcat]'))) {
        S.emojiCat = +el.dataset.gmEmcat; S.emojiQuery = '';
        renderPopover();
        return;
      }
      if ((el = e.target.closest('[data-gm-imgsize]'))) { resizeSelectedImage(el.dataset.gmImgsize); return; }
      if ((el = e.target.closest('[data-gm-rmpill]'))) {
        var p = el.dataset.gmRmpill.split(':');
        (p[0] === 'to' ? S.to : S.cc).splice(+p[1], 1);
        S.editedRecips = true;
        renderRecipients();
        return;
      }
      if ((el = e.target.closest('[data-gm-sug]'))) {
        var sp = el.dataset.gmSug.split(':');
        pickSuggestion(sp[0], +sp[1]);
        return;
      }
      if ((el = e.target.closest('[data-gm-rmatt]'))) { removeAttachment(+el.dataset.gmRmatt); return; }
      if ((el = e.target.closest('[data-gm-rmerr]'))) {
        var errSpan = el.closest('.gm-img-err');
        if (errSpan && errSpan.parentNode) errSpan.parentNode.removeChild(errSpan);
        updatePlaceholder();
        return;
      }
      if ((el = e.target.closest('[data-gm-act]'))) {
        var act = el.dataset.gmAct;
        if (act === 'send') sendNow();
        else if (act === 'toggle-fmt') { S.showBar = !S.showBar; S.popover = null; renderPopover(); syncToolbarState(); }
        else if (act === 'attach') { if (!S.sending) fileAttachInput.click(); }
        else if (act === 'photo') { if (!S.sending) { saveRange(); S.popover = null; renderPopover(); filePhotoInput.click(); } }
        else if (act === 'discard') close(false);
        else if (act === 'show-cc') { S.showCc = true; renderRecipients(); var ccIn = S.el.querySelector('#gm-cc'); if (ccIn) ccIn.focus(); }
        else if (act === 'expand') { S.expanded = !S.expanded; S.el.classList.toggle('gm-expanded', S.expanded); renderRecipients(); if (S.onStateChange) S.onStateChange(); }
        else if (act === 'trim') { S.showTrimmed = !S.showTrimmed; renderTrimmed(); }
        else if (act === 'apply-link') applyLink();
        else if (act === 'rm-link') removeLink();
        else if (act === 'rm-img') removeSelectedImage();
        else if (act === 'close-pop') { S.popover = null; renderPopover(); restoreRange(); }
        else if (act === 'clear-err') { S.err = null; S.waiting = false; renderError(); }
        return;
      }
      if ((el = e.target.closest('[data-gm-chipbox]'))) {
        var inp = S.el.querySelector('#' + el.dataset.gmChipbox);
        if (inp) inp.focus();
        return;
      }
      if (S.popover && !e.target.closest('#gm-pop') && !e.target.closest('#gm-mode-menu')) {
        S.popover = null;
        renderPopover();
      }
    });

    // Draft events
    S.draftEl.addEventListener('paste', handlePaste);
    S.draftEl.addEventListener('input', function () {
      clearSelectedImage();
      updatePlaceholder();
      refreshWait();
      syncToolbarState();
    });
    S.draftEl.addEventListener('keyup', syncToolbarState);
    S.draftEl.addEventListener('mouseup', syncToolbarState);
    S.draftEl.addEventListener('click', function (e) {
      if (e.target && e.target.tagName === 'IMG' && !e.target.dataset.uploading) {
        selectImage(e.target);
        return;
      }
      clearSelectedImage();
      syncToolbarState();
    });

    // Recipient inputs & emoji search input
    card.addEventListener('input', function (e) {
      if (!S) return;
      if (e.target.id === 'gm-em-q') {
        S.emojiQuery = e.target.value;
        var grid = S.el.querySelector('#gm-em-grid');
        if (grid) grid.innerHTML = emojiButtonsHtml();
        return;
      }
      var ctx = recipInputCtx(e.target.id);
      if (ctx) {
        S[ctx.textKey] = e.target.value;
        S.sugIdx = 0; S.sugClosed = false;
        renderSugs();
      }
    });

    card.addEventListener('focusin', function (e) {
      if (recipInputCtx(e.target.id)) renderSugs();
    });
    card.addEventListener('focusout', function (e) {
      var ctx = recipInputCtx(e.target.id);
      if (!ctx) return;
      var raw = e.target.value.trim();
      if (raw) {
        var p = parsePersonInput(raw);
        if (p) {
          addUniquePerson(ctx.list, p);
          S[ctx.textKey] = '';
          S.editedRecips = true;
          renderRecipients();
          return;
        }
      }
      var box = S.el && S.el.querySelector('#' + ctx.sugsId);
      if (box) box.hidden = true;
    });

    // Keyboard shortcuts inside the Gmail card
    card.addEventListener('keydown', function (e) {
      if (!S || S.sending) return;
      var mod = e.metaKey || e.ctrlKey;
      var id = e.target && e.target.id;

      // Send: Cmd/Ctrl+Enter anywhere in the Gmail card
      if (e.key === 'Enter' && mod) {
        e.preventDefault();
        e.stopPropagation();
        sendNow();
        return;
      }

      // Link dialog keys
      if (S.popover === 'link' && (id === 'gm-lurl' || id === 'gm-ltxt')) {
        if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); e.stopPropagation(); applyLink(); return; }
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); S.popover = null; renderPopover(); restoreRange(); return; }
        return;
      }

      // Emoji search Escape
      if (S.popover === 'emoji' && e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation(); S.popover = null; renderPopover(); restoreRange(); return;
      }

      // Recipient To/Cc inputs
      var ctx = recipInputCtx(id);
      if (ctx) {
        var matches = currentSuggestions(ctx);
        if (e.key === 'ArrowDown' && matches.length) { e.preventDefault(); S.sugIdx = (S.sugIdx + 1) % matches.length; renderSugs(); return; }
        if (e.key === 'ArrowUp' && matches.length) { e.preventDefault(); S.sugIdx = (S.sugIdx - 1 + matches.length) % matches.length; renderSugs(); return; }
        if (e.key === 'Escape' && matches.length) { e.preventDefault(); e.stopPropagation(); S.sugClosed = true; renderSugs(); return; }
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          if (e.target.value.trim()) { commitRecipientInput(ctx); return; }
          if (id === 'gm-to' && (S.showCc || S.cc.length)) { var cc = S.el.querySelector('#gm-cc'); if (cc) cc.focus(); }
          else S.draftEl.focus();
          return;
        }
        if (e.key === 'Tab' && !e.shiftKey && e.target.value.trim()) { e.preventDefault(); commitRecipientInput(ctx); return; }
        if (e.key === ',' && e.target.value.trim() && parsePersonInput(e.target.value)) { e.preventDefault(); commitRecipientInput(ctx); return; }
        if (e.key === 'Backspace' && !e.target.value && e.target.selectionStart === 0 && ctx.list.length) {
          e.preventDefault();
          ctx.list.pop();
          S.editedRecips = true;
          renderRecipients();
          var again = S.el.querySelector('#' + id);
          if (again) again.focus();
          return;
        }
      }

      // Formatting shortcuts inside #gm-draft
      if (e.target === S.draftEl || S.draftEl.contains(e.target)) {
        clearSelectedImage();
        if (mod && !e.altKey) {
          var k = e.key.toLowerCase();
          if (k === 'k' && !e.shiftKey) { e.preventDefault(); saveRange(); S.popover = S.popover === 'link' ? null : 'link'; renderPopover(); return; }
          if (k === '\\' && !e.shiftKey) { e.preventDefault(); execCmd('clear'); return; }
          if (k === ']' && !e.shiftKey) { e.preventDefault(); execCmd('indent'); return; }
          if (k === '[' && !e.shiftKey) { e.preventDefault(); execCmd('outdent'); return; }
          if (e.shiftKey && k === 'x') { e.preventDefault(); execCmd('strikeThrough'); return; }
          if (e.shiftKey && (e.code === 'Digit7' || k === '7')) { e.preventDefault(); execCmd('insertOrderedList'); return; }
          if (e.shiftKey && (e.code === 'Digit8' || k === '8')) { e.preventDefault(); execCmd('insertUnorderedList'); return; }
          if (e.shiftKey && (e.code === 'Digit9' || k === '9')) { e.preventDefault(); execCmd('quote'); return; }
          if (e.shiftKey && k === 'l') { e.preventDefault(); applyAlign('justifyLeft'); return; }
          if (e.shiftKey && k === 'e') { e.preventDefault(); applyAlign('justifyCenter'); return; }
          if (e.shiftKey && k === 'r') { e.preventDefault(); applyAlign('justifyRight'); return; }
        }
        if (e.key === 'Tab') {
          var r = selectionInsideDraft();
          if (r && ancestorTag(r.commonAncestorContainer, 'LI')) {
            e.preventDefault();
            execCmd(e.shiftKey ? 'outdent' : 'indent');
          }
        }
      }
    });

    // Drag-and-drop file attachments onto the Gmail card
    var depth = 0;
    card.addEventListener('dragenter', function (e) {
      if (S.sending || !e.dataTransfer || e.dataTransfer.types.indexOf('Files') === -1) return;
      e.preventDefault();
      depth++;
      card.classList.add('gm-drag');
    });
    card.addEventListener('dragover', function (e) {
      if (S.sending || !e.dataTransfer || e.dataTransfer.types.indexOf('Files') === -1) return;
      e.preventDefault();
    });
    card.addEventListener('dragleave', function () {
      depth = Math.max(0, depth - 1);
      if (depth === 0) card.classList.remove('gm-drag');
    });
    card.addEventListener('drop', function (e) {
      depth = 0;
      card.classList.remove('gm-drag');
      if (S.sending || !e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
      e.preventDefault();
      e.stopPropagation();
      addAttachments(e.dataTransfer.files);
    });
  }

  function switchMode(newMode) {
    if (!S) return;
    S.popover = null;
    if (S.mode !== newMode) {
      S.mode = newMode;
      S.editedRecips = false;
      if (newMode === 'forward') {
        S.to = []; S.cc = []; S.showCc = false;
      } else if (S.recips) {
        var chosen = newMode === 'all' ? S.recips.all : S.recips.reply;
        S.to = clonePeople(chosen.to);
        S.cc = clonePeople(chosen.cc);
        S.showCc = S.cc.length > 0;
      }
      renderRecipients();
      updatePlaceholder();
      if (S.showTrimmed) renderTrimmed();
      if (newMode === 'forward') {
        var toIn = S.el.querySelector('#gm-to');
        if (toIn) toIn.focus();
      } else {
        S.draftEl.focus();
      }
    }
    renderPopover();
    if (S.onStateChange) S.onStateChange();
  }

  document.addEventListener('selectionchange', function () {
    if (S && selectionInsideDraft()) syncToolbarState();
  });

  function handleEscape() {
    if (!S) return false;
    if (S.sending) return true;
    if (S.popover) {
      S.popover = null;
      renderPopover();
      restoreRange();
      return true;
    }
    if (selectedImg) {
      clearSelectedImage();
      S.draftEl.focus();
      return true;
    }
    close(true);
    return true;
  }

  window.GmailReply = {
    open: open,
    close: close,
    isOpen: function () { return S !== null; },
    isSending: function () { return !!(S && S.sending); },
    isExpanded: function () { return !!(S && S.expanded); },
    hasDraft: function (threadId) { return !!drafts[threadId]; },
    handleEscape: handleEscape,
    send: sendNow,
    avatarColor: avatarColor,
    avatarInitial: avatarInitial,
    ICO: ICO
  };
})();
