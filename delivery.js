/* ============================================================
   NIKX face fx — delivery.js
   Video hand-off: after a recording stops the visitor may ask
   for a download link by email and/or SMS.

   ------------------------------------------------------------
   HONEST SCOPE — READ THIS FIRST
   ------------------------------------------------------------
   A static page cannot send email or SMS. There is no backend
   in this project. This module therefore implements the whole
   CLIENT side — form, validation, consent, queue, retry — and
   hands off to exactly ONE integration seam: CONFIG.endpoint,
   which the operator points at their own server. That server
   is the thing that actually sends the mail or the text.

   With CONFIG.endpoint empty (the default) the module runs in
   OFFLINE MODE: the clip is saved to this machine, the request
   is parked in the queue, and the UI says so in plain words.
   It never claims anything was sent, because nothing was.

   ------------------------------------------------------------
   PUBLIC API (the host wires these)
   ------------------------------------------------------------
     window.Delivery.offer(blob, meta)  — call when a recording stops
     window.Delivery.open()             — reopen the pending queue
     window.Delivery.pending()          — count of undelivered requests
     window.Delivery.onChange           — assign a function; called with
                                          the new pending count whenever
                                          it changes

     meta = { effect:'slice', durationMs:12400, w:1280, h:720,
              time:1735301234567 }

   ------------------------------------------------------------
   WHAT GETS POSTED (when endpoint is set)
   ------------------------------------------------------------
   POST <CONFIG.endpoint>, Content-Type: multipart/form-data
   (boundary set by the browser — do not set it by hand).

     <CONFIG.uploadField>  the WebM file, filename nikx-<effect>-<time>.webm
     email                 normalised address, or '' if not given
     phone                 E.164-ish digits, or '' if not given
     effect                meta.effect
     durationMs            meta.durationMs
     width, height         meta.w, meta.h
     recordedAt            meta.time (epoch ms)
     bytes                 blob.size
     mimeType              blob.type
     requestId             client-generated id, stable across retries
                           — use it to de-duplicate replayed uploads
     consent               'true' (never sent without it)
     consentAt             epoch ms the box was ticked
     client                'nikx-face-fx/delivery-1'

   Any 2xx is treated as success. Anything else — including a
   network failure — is a real, visible error with a Retry.
   ============================================================ */

(function (window, document) {
  'use strict';

  /* ==========================================================
     OPERATOR CONFIG
     The only thing an operator should need to edit.
     ========================================================== */
  var CONFIG = {
    endpoint: '',            // e.g. 'https://booth.example.com/api/deliver' — empty = offline mode
    uploadField: 'video',
    retries: 3,              // retries AFTER the first try, so 3 => up to 4 attempts
    retryDelayMs: 4000       // base backoff; doubles each retry, capped at 60s
  };

  /* ==========================================================
     Constants
     ========================================================== */
  var LS_KEY = 'nikx.delivery.queue.v1';
  var MAX_ROWS = 60;            // hard cap on stored records
  var BIG_BYTES = 25 * 1024 * 1024;
  var LONG_MS = 90 * 1000;

  var PRIVACY_LINE =
    'Used only to send you this clip. Stored on this machine until it is ' +
    'delivered, then deleted. Nothing else, nowhere else.';

  /* ==========================================================
     State
     ========================================================== */

  /* Persisted metadata records. NEVER contains a blob — a Blob
     cannot be stringified into localStorage, and a base64 copy
     of a 40MB clip would blow the quota instantly. */
  var queue = [];

  /* Session-only blob store: id -> { blob, url }. Dies on reload,
     which is exactly why restored entries are marked 'expired'. */
  var blobs = {};

  var backlog = [];        // offers that arrived while a modal was up
  var wantQueue = false;   // open() called while an offer was up
  var lastCount = -1;

  var root = null, scrim = null, modal = null, live = null;
  var view = null;         // null | 'offer' | 'queue'
  var offer = null;        // { id, blob, meta, url }
  var lastFocus = null;

  /* ==========================================================
     Storage — degrades to memory when localStorage is blocked
     (private mode, file:// with strict settings, quota full).
     Never throws.
     ========================================================== */
  var storageOK = (function () {
    try {
      var k = '__nikx_probe__';
      window.localStorage.setItem(k, '1');
      window.localStorage.removeItem(k);
      return true;
    } catch (e) {
      return false;
    }
  }());

  function load() {
    if (!storageOK) return [];
    try {
      var raw = window.localStorage.getItem(LS_KEY);
      if (!raw) return [];
      var parsed = JSON.parse(raw);
      return Object.prototype.toString.call(parsed) === '[object Array]' ? parsed : [];
    } catch (e) {
      return [];   // corrupt payload — start clean rather than break the booth
    }
  }

  function save() {
    if (!storageOK) return;
    try {
      /* Strip runtime-only fields before persisting. */
      var out = [];
      for (var i = 0; i < queue.length; i++) {
        var e = queue[i], c = {};
        for (var k in e) {
          if (!e.hasOwnProperty(k)) continue;
          if (k === 'busy' || k === 'ctl' || k === 'timer') continue;
          c[k] = e[k];
        }
        out.push(c);
      }
      window.localStorage.setItem(LS_KEY, JSON.stringify(out));
    } catch (e) {
      /* Quota or a locked-down browser. Keep running in memory. */
      storageOK = false;
    }
  }

  /* ==========================================================
     Small helpers
     ========================================================== */

  function uid() {
    return 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function pad2(n) { n = String(n); return n.length < 2 ? '0' + n : n; }

  function fmtBytes(n) {
    if (typeof n !== 'number' || !isFinite(n) || n < 0) return '—';
    if (n < 1024) return n + ' B';
    var u = ['KB', 'MB', 'GB'], i = -1, v = n;
    do { v /= 1024; i++; } while (v >= 1024 && i < u.length - 1);
    return (v < 10 ? v.toFixed(1) : Math.round(v)) + ' ' + u[i];
  }

  function fmtDur(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return '—';
    var s = Math.round(ms / 1000);
    var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    return (h ? h + ':' + pad2(m) : String(m)) + ':' + pad2(r);
  }

  function fmtTime(ts) {
    var d = new Date(ts || Date.now());
    if (isNaN(d.getTime())) return '—';
    return pad2(d.getDate()) + '/' + pad2(d.getMonth() + 1) + ' ' +
           pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function bullets(n) {
    var s = '';
    for (var i = 0; i < n; i++) s += '•';
    return s;
  }

  /* j••••n@gmail.com — keep first + last of the local part. */
  function maskEmail(addr) {
    if (!addr) return '';
    var at = addr.lastIndexOf('@');
    if (at < 1) return bullets(Math.min(addr.length, 6));
    var local = addr.slice(0, at), dom = addr.slice(at);
    if (local.length <= 2) return local.charAt(0) + bullets(3) + dom;
    return local.charAt(0) + bullets(Math.min(local.length - 2, 6)) +
           local.charAt(local.length - 1) + dom;
  }

  /* +44 ••• ••• 891 — keep the country prefix and the last 3 digits. */
  function maskPhone(num) {
    if (!num) return '';
    var plus = num.charAt(0) === '+';
    var d = num.replace(/\D/g, '');
    if (d.length <= 4) return (plus ? '+' : '') + bullets(d.length);
    var head = d.slice(0, plus ? Math.min(2, d.length - 3) : 0);
    var tail = d.slice(-3);
    /* Capped at 6 bullets: the mask must not leak the real length. */
    var hidden = Math.min(d.length - head.length - tail.length, 6);
    var mid = '', i;
    for (i = 0; i < hidden; i++) {
      mid += '•';
      if ((i + 1) % 3 === 0 && i + 1 < hidden) mid += ' ';
    }
    return (plus ? '+' : '') + head + (head ? ' ' : '') + mid + ' ' + tail;
  }

  /* Deliberately permissive: one @, a dot in the domain, a TLD of
     2+ chars. Allows +tags, apostrophes, long TLDs (.photography),
     and hyphenated domains. Over-strict email regexes reject real
     addresses, which at a booth means a lost clip. */
  var RE_EMAIL = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+@[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,}$/;

  function checkEmail(raw) {
    var v = String(raw == null ? '' : raw).replace(/^\s+|\s+$/g, '');
    if (!v) return { empty: true, ok: false, value: '' };
    if (v.length > 254 || v.indexOf('..') !== -1) {
      return { empty: false, ok: false, value: v, msg: 'That address does not look right.' };
    }
    if (!RE_EMAIL.test(v)) {
      return { empty: false, ok: false, value: v, msg: 'Needs to look like name@example.com' };
    }
    return { empty: false, ok: true, value: v };
  }

  /* Accepts international input. Spaces, dashes, parentheses, dots
     and non-breaking spaces are stripped. One optional leading '+'.
     7–15 digits (E.164 caps at 15). Anything else is rejected. */
  function checkPhone(raw) {
    var v = String(raw == null ? '' : raw).replace(/^\s+|\s+$/g, '');
    if (!v) return { empty: true, ok: false, value: '' };

    var cleaned = v.replace(/[\s\u00a0\u2007\u202f().\-\u2010-\u2015\u2212]/g, '');
    var plus = cleaned.charAt(0) === '+';
    if (plus) cleaned = cleaned.slice(1);

    if (!/^[0-9]+$/.test(cleaned)) {
      return { empty: false, ok: false, value: v,
               msg: 'Digits only, with an optional leading +. No letters.' };
    }
    if (cleaned.length < 7) {
      return { empty: false, ok: false, value: v,
               msg: 'Too short — a number needs at least 7 digits.' };
    }
    if (cleaned.length > 15) {
      return { empty: false, ok: false, value: v,
               msg: 'Too long — a number is at most 15 digits.' };
    }
    return { empty: false, ok: true, value: (plus ? '+' : '') + cleaned, hadPlus: plus };
  }

  function filenameFor(meta) {
    var fx = String((meta && meta.effect) || 'clip').replace(/[^A-Za-z0-9_-]+/g, '-');
    var t = (meta && meta.time) || Date.now();
    return 'nikx-' + fx + '-' + t + '.webm';
  }

  /* Triggers a local save with a throwaway <a download>. Same
     technique app.js uses, kept independent so nothing is shared. */
  function saveLocal(blob, name) {
    try {
      var a = document.createElement('a');
      var u = URL.createObjectURL(blob);
      a.href = u;
      a.download = name;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(function () {
        try { URL.revokeObjectURL(u); } catch (e) {}
        if (a.parentNode) a.parentNode.removeChild(a);
      }, 20000);
      return true;
    } catch (e) {
      return false;
    }
  }

  function dropBlob(id) {
    var b = blobs[id];
    if (b) {
      if (b.url) { try { URL.revokeObjectURL(b.url); } catch (e) {} }
      delete blobs[id];
    }
  }

  /* ==========================================================
     Pending accounting
     'pending' and 'failed' still owe the visitor a delivery.
     'sent' is done; 'expired' can no longer be delivered.
     ========================================================== */
  function pendingCount() {
    var n = 0;
    for (var i = 0; i < queue.length; i++) {
      if (queue[i].status === 'pending' || queue[i].status === 'failed') n++;
    }
    return n;
  }

  function notify() {
    var n = pendingCount();
    if (n === lastCount) return;
    lastCount = n;
    try {
      if (window.Delivery && typeof window.Delivery.onChange === 'function') {
        window.Delivery.onChange(n);
      }
    } catch (e) {
      /* A host callback must never take the module down. */
      if (window.console) console.error('Delivery.onChange threw:', e);
    }
  }

  function announce(msg) {
    if (live) live.textContent = msg;
  }

  /* ==========================================================
     DOM plumbing
     ========================================================== */

  function ensureRoot() {
    if (root && root.parentNode) return root;
    root = document.getElementById('deliveryRoot');
    if (!root) {                       // host forgot the mount point
      root = document.createElement('div');
      root.id = 'deliveryRoot';
      document.body.appendChild(root);
    }
    return root;
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  var FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),' +
                  'select:not([disabled]),textarea:not([disabled]),' +
                  'video[controls],[tabindex]:not([tabindex="-1"])';

  function focusables() {
    if (!modal) return [];
    var all = modal.querySelectorAll(FOCUSABLE), out = [], i;
    for (i = 0; i < all.length; i++) {
      var n = all[i];
      /* offsetParent is null for display:none subtrees. */
      if (n.offsetParent !== null || n === document.activeElement) out.push(n);
    }
    return out;
  }

  function onKey(ev) {
    /* Nothing typed in the modal may reach the host's global hotkeys —
       app.js ignores INPUT/SELECT/TEXTAREA but not buttons, so a stray
       "R" on a focused button would start a recording behind us. */
    ev.stopPropagation();

    if (ev.key === 'Escape' || ev.keyCode === 27) {
      requestClose();
      return;
    }
    if (ev.key !== 'Tab' && ev.keyCode !== 9) return;

    /* Focus trap: Tab must not escape the modal into the app behind. */
    var f = focusables();
    if (!f.length) { ev.preventDefault(); return; }
    var first = f[0], last = f[f.length - 1], a = document.activeElement;
    if (ev.shiftKey && (a === first || !modal.contains(a))) {
      ev.preventDefault(); last.focus();
    } else if (!ev.shiftKey && (a === last || !modal.contains(a))) {
      ev.preventDefault(); first.focus();
    }
  }

  function mountScrim(wide) {
    ensureRoot();
    if (!scrim) {
      scrim = el('div', 'dlv-scrim');
      /* Bubble phase: the field still receives the keystroke, but the
         event stops here and never reaches the host's window listener. */
      scrim.addEventListener('keydown', onKey, false);
      /* Clicking the backdrop is the same as asking to close. */
      scrim.addEventListener('mousedown', function (ev) {
        if (ev.target === scrim) requestClose();
      });
      root.appendChild(scrim);
    }
    scrim.innerHTML = '';
    modal = el('div', 'dlv-modal' + (wide ? ' wide' : ''));
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'dlvTitle');
    scrim.appendChild(modal);

    live = el('div', 'dlv-sr');
    live.setAttribute('role', 'status');
    live.setAttribute('aria-live', 'polite');
    modal.appendChild(live);
    return modal;
  }

  function head(title, sub, note) {
    var h = el('div', 'dlv-head');
    var t = el('span', 'dlv-title', title);
    t.id = 'dlvTitle';
    h.appendChild(t);
    if (sub) h.appendChild(el('span', 'dlv-sub', sub));
    if (note) h.appendChild(el('span', 'dlv-headnote', note));
    return h;
  }

  function teardown() {
    if (scrim && scrim.parentNode) scrim.parentNode.removeChild(scrim);
    scrim = null; modal = null; live = null; view = null; ui = null;
    if (lastFocus && lastFocus.focus) {
      try { lastFocus.focus(); } catch (e) {}
    }
    lastFocus = null;
  }

  /* After any modal closes, drain whatever piled up behind it.
     offer() never stacks a second modal on top of the first. */
  function drain() {
    if (backlog.length) {
      var next = backlog.shift();
      openOffer(next.blob, next.meta);
      return;
    }
    if (wantQueue) { wantQueue = false; openQueue(); }
  }

  function closeAll() {
    if (view === 'offer' && offer) {
      /* The visitor walked away without choosing. Keep the blob in
         session memory so the queue can still offer a download. */
      parkAbandoned();
    }
    teardown();
    drain();
  }

  /* ==========================================================
     Offer view
     ========================================================== */

  var ui = null;   // handles into the current offer form

  function openOffer(blob, meta) {
    /* Guard: an offer arriving while something is already open goes
       into the backlog instead of stacking a second dialog. */
    if (view) { backlog.push({ blob: blob, meta: meta }); return; }

    lastFocus = document.activeElement;
    view = 'offer';
    meta = meta || {};

    var id = uid();
    var url = null;
    try { url = URL.createObjectURL(blob); } catch (e) { url = null; }
    offer = { id: id, blob: blob, meta: meta, url: url, parked: false };
    blobs[id] = { blob: blob, url: url };

    var broken = !blob || typeof blob.size !== 'number' || blob.size === 0;

    var m = mountScrim(false);
    m.appendChild(head('Your clip', 'NIKX', fmtTime(meta.time)));

    var body = el('div', 'dlv-body');
    m.appendChild(body);

    /* ---- preview ---- */
    var prev = el('div', 'dlv-preview');
    if (url && !broken) {
      var v = document.createElement('video');
      v.setAttribute('controls', 'controls');
      v.setAttribute('playsinline', 'playsinline');
      v.setAttribute('preload', 'metadata');
      v.src = url;
      /* A blob that will not decode must say so, not sit blank. */
      v.addEventListener('error', function () {
        prev.innerHTML = '';
        prev.appendChild(el('div', 'dlv-nopreview',
          'Preview unavailable — this browser cannot play the clip back. ' +
          'The file itself may still be fine.'));
      });
      prev.appendChild(v);
    } else {
      prev.appendChild(el('div', 'dlv-nopreview',
        broken ? 'The recording came back empty.' : 'Preview unavailable.'));
    }
    body.appendChild(prev);

    /* ---- facts ---- */
    var facts = el('div', 'dlv-facts');
    function fact(label, value) {
      var f = el('div', 'dlv-fact', label + ' ');
      f.appendChild(el('b', null, value));
      facts.appendChild(f);
    }
    fact('FX', String(meta.effect || 'unknown'));
    fact('LEN', fmtDur(meta.durationMs));
    fact('SIZE', broken ? '0 B' : fmtBytes(blob.size));
    if (meta.w && meta.h) fact('DIM', meta.w + '×' + meta.h);
    body.appendChild(facts);

    if (broken) {
      /* Nothing to deliver. Say it, and offer only the way out. */
      var bad = el('p', 'dlv-note warn',
        'This recording is empty, so there is nothing to send or save. ' +
        'Close this and record again.');
      body.appendChild(bad);

      var foot0 = el('div', 'dlv-foot');
      var closeB = el('button', 'dlv-btn', 'CLOSE');
      closeB.type = 'button';
      closeB.addEventListener('click', function () {
        dropBlob(id); offer = null; teardown(); drain();
      });
      foot0.appendChild(closeB);
      m.appendChild(foot0);
      closeB.focus();
      return;
    }

    if (blob.size > BIG_BYTES || (meta.durationMs || 0) > LONG_MS) {
      body.appendChild(el('p', 'dlv-note',
        'Long clip (' + fmtDur(meta.durationMs) + ', ' + fmtBytes(blob.size) +
        '). Sending it may take a while — please stay on this screen.'));
    }

    body.appendChild(el('p', 'dlv-note',
      'Give an email address, a phone number, or both — one is enough.'));

    /* ---- email field ---- */
    var fEmail = el('div', 'dlv-field');
    var lEmail = el('label', null, 'Email');
    lEmail.setAttribute('for', 'dlvEmail');
    var iEmail = document.createElement('input');
    iEmail.type = 'email';
    iEmail.id = 'dlvEmail';
    iEmail.name = 'email';
    iEmail.placeholder = 'you@example.com';
    iEmail.setAttribute('autocomplete', 'email');
    iEmail.setAttribute('inputmode', 'email');
    iEmail.setAttribute('autocapitalize', 'off');
    iEmail.setAttribute('autocorrect', 'off');
    iEmail.setAttribute('spellcheck', 'false');
    iEmail.setAttribute('aria-describedby', 'dlvEmailErr');
    var eEmail = el('p', 'dlv-err'); eEmail.id = 'dlvEmailErr';
    fEmail.appendChild(lEmail); fEmail.appendChild(iEmail); fEmail.appendChild(eEmail);
    body.appendChild(fEmail);

    /* ---- phone field ---- */
    var fPhone = el('div', 'dlv-field');
    var lPhone = el('label', null, 'Phone');
    lPhone.setAttribute('for', 'dlvPhone');
    var iPhone = document.createElement('input');
    iPhone.type = 'tel';
    iPhone.id = 'dlvPhone';
    iPhone.name = 'phone';
    iPhone.placeholder = '+44 7700 900891';
    iPhone.setAttribute('autocomplete', 'tel');
    iPhone.setAttribute('inputmode', 'tel');
    iPhone.setAttribute('autocapitalize', 'off');
    iPhone.setAttribute('autocorrect', 'off');
    iPhone.setAttribute('spellcheck', 'false');
    iPhone.setAttribute('aria-describedby', 'dlvPhoneHint dlvPhoneErr');
    var hPhone = el('p', 'dlv-hint'); hPhone.id = 'dlvPhoneHint';
    var ePhone = el('p', 'dlv-err'); ePhone.id = 'dlvPhoneErr';
    fPhone.appendChild(lPhone); fPhone.appendChild(iPhone);
    fPhone.appendChild(hPhone); fPhone.appendChild(ePhone);
    body.appendChild(fPhone);

    /* ---- consent ---- */
    var consent = el('div', 'dlv-consent');
    var cRow = el('label', 'dlv-consentRow');
    cRow.setAttribute('for', 'dlvConsent');
    var cBox = document.createElement('input');
    cBox.type = 'checkbox';
    cBox.id = 'dlvConsent';
    cRow.appendChild(cBox);
    cRow.appendChild(el('span', null,
      'I agree that my email address and/or phone number are used to send me this clip.'));
    consent.appendChild(cRow);
    consent.appendChild(el('p', 'dlv-privacy', PRIVACY_LINE + (storageOK ? '' :
      ' (Storage is blocked in this browser, so the request is held in memory only ' +
      'and is lost if the page reloads.)')));
    body.appendChild(consent);

    /* ---- status block (hidden until something happens) ---- */
    var status = el('div', 'dlv-status');
    status.style.display = 'none';
    var sHead = el('div', 'dlv-statusHead', '');
    var sBody = el('p', 'dlv-statusBody', '');
    status.appendChild(sHead); status.appendChild(sBody);
    body.insertBefore(status, prev.nextSibling);

    /* ---- footer ---- */
    var foot = el('div', 'dlv-foot');

    var confirmBox = el('div', 'dlv-confirm');
    var confirmMsg = el('p', 'dlv-confirmMsg', '');
    var confirmRow = el('div', 'dlv-btnRow');
    var confirmYes = el('button', 'dlv-btn primary', 'YES, DISCARD');
    var confirmNo = el('button', 'dlv-btn', 'KEEP EDITING');
    confirmYes.type = 'button'; confirmNo.type = 'button';
    confirmRow.appendChild(confirmYes); confirmRow.appendChild(confirmNo);
    confirmBox.appendChild(confirmMsg); confirmBox.appendChild(confirmRow);
    foot.appendChild(confirmBox);

    var bSend = el('button', 'dlv-btn primary', 'SEND ME THE LINK');
    bSend.type = 'button';
    bSend.disabled = true;
    var row = el('div', 'dlv-btnRow');
    var bSave = el('button', 'dlv-btn', 'JUST DOWNLOAD');
    var bDrop = el('button', 'dlv-btn danger', 'DISCARD');
    bSave.type = 'button'; bDrop.type = 'button';
    row.appendChild(bSave); row.appendChild(bDrop);
    foot.appendChild(bSend);
    foot.appendChild(row);
    m.appendChild(foot);

    ui = {
      id: id, body: body, foot: foot,
      email: iEmail, phone: iPhone, consent: cBox,
      emailErr: eEmail, phoneErr: ePhone, phoneHint: hPhone,
      consentBox: consent,
      status: status, sHead: sHead, sBody: sBody,
      send: bSend, save: bSave, drop: bDrop,
      confirm: confirmBox, confirmMsg: confirmMsg,
      confirmYes: confirmYes, confirmNo: confirmNo,
      sending: false, done: false, entry: null
    };

    /* ---- behaviour ---- */

    function syncSend() {
      if (ui.sending || ui.done) return;
      var okOne = checkEmail(iEmail.value).ok || checkPhone(iPhone.value).ok;
      bSend.disabled = !(okOne && cBox.checked);
    }

    function showErr(node, input, msg) {
      if (msg) {
        node.textContent = msg;
        node.className = 'dlv-err on';
        if (input) input.setAttribute('aria-invalid', 'true');
      } else {
        node.textContent = '';
        node.className = 'dlv-err';
        if (input) input.removeAttribute('aria-invalid');
      }
    }

    function validateEmail(showEmpty) {
      var r = checkEmail(iEmail.value);
      if (r.empty) { showErr(eEmail, iEmail, showEmpty ? 'Enter an email or a phone number.' : ''); return r; }
      showErr(eEmail, iEmail, r.ok ? '' : r.msg);
      return r;
    }

    function validatePhone(showEmpty) {
      var r = checkPhone(iPhone.value);
      if (r.empty) {
        showErr(ePhone, iPhone, showEmpty ? 'Enter an email or a phone number.' : '');
        hPhone.className = 'dlv-hint';
        return r;
      }
      showErr(ePhone, iPhone, r.ok ? '' : r.msg);
      if (r.ok) {
        /* Show the exact string that will be submitted. */
        hPhone.textContent = 'Will be sent as ' + r.value +
          (r.hadPlus ? '' : '  (no country code given — add + and the country code if it is not local)');
        hPhone.className = 'dlv-hint on';
      } else {
        hPhone.className = 'dlv-hint';
      }
      return r;
    }

    iEmail.addEventListener('blur', function () { validateEmail(false); });
    iPhone.addEventListener('blur', function () { validatePhone(false); });
    iEmail.addEventListener('input', function () {
      if (eEmail.className.indexOf('on') !== -1) validateEmail(false);
      syncSend();
    });
    iPhone.addEventListener('input', function () {
      if (ePhone.className.indexOf('on') !== -1) validatePhone(false);
      syncSend();
    });
    cBox.addEventListener('change', function () {
      consent.className = 'dlv-consent';
      syncSend();
    });

    /* These three use .onclick rather than addEventListener on purpose:
       the failure and offline states REPLACE their behaviour, and a
       stacked listener would fire the old action as well (a second
       submitOffer() would queue the same clip twice). */
    bSend.onclick = function () { submitOffer(); };

    bSave.onclick = function () {
      var ok = saveLocal(blob, filenameFor(meta));
      if (!ok) {
        setStatus('bad', 'COULD NOT SAVE',
          'The browser refused the download. Try again, or ask the operator.');
        return;
      }
      announce('Clip saved to this machine.');
      dropBlob(id);
      offer = null;
      ui = null;
      teardown();
      drain();
    };

    bDrop.onclick = function () {
      askConfirm('Discard this clip? It is not saved anywhere and cannot be recovered.',
        'YES, DISCARD', function () {
          dropBlob(id);          // revokes the object URL too
          offer = null;
          ui = null;
          teardown();
          drain();
        });
    };

    confirmNo.addEventListener('click', function () {
      confirmBox.className = 'dlv-confirm';
      bSend.focus();
    });

    /* Focus the first field so a kiosk keyboard opens straight away. */
    setTimeout(function () { try { iEmail.focus(); } catch (e) {} }, 0);
    notify();
  }

  function askConfirm(msg, yesLabel, fn) {
    if (!ui) return;
    ui.confirmMsg.textContent = msg;
    ui.confirmYes.textContent = yesLabel;
    ui.confirm.className = 'dlv-confirm on';
    ui.confirmYes.onclick = function () {
      ui.confirm.className = 'dlv-confirm';
      fn();
    };
    ui.confirmYes.focus();
  }

  function setStatus(kind, title, text, extra) {
    if (!ui) return;
    ui.status.style.display = '';
    ui.status.className = 'dlv-status' + (kind ? ' ' + kind : '');
    ui.sHead.textContent = title;
    ui.sBody.textContent = text;
    /* Rebuild the bar/extra area each time. */
    while (ui.status.childNodes.length > 2) ui.status.removeChild(ui.status.lastChild);
    if (extra === 'bar') ui.status.appendChild(el('div', 'dlv-bar'));
    announce(title + '. ' + text);
  }

  function formDisabled(on) {
    if (!ui) return;
    ui.email.disabled = on;
    ui.phone.disabled = on;
    ui.consent.disabled = on;
    ui.send.disabled = on;
    ui.save.disabled = on;
    ui.drop.disabled = on;
  }

  /* Did the visitor put anything in? Used by Escape / backdrop. */
  function dirty() {
    if (!ui) return false;
    return !!(ui.email.value || ui.phone.value || ui.consent.checked);
  }

  function requestClose() {
    if (view === 'queue') { teardown(); drain(); return; }
    /* No form on screen (e.g. the empty-recording notice): nothing was
       typed, so there is nothing to confirm — just clean up. */
    if (view !== 'offer' || !ui) { parkAbandoned(); teardown(); drain(); return; }
    if (ui.sending) return;                 // never yank a live upload
    if (ui.done) { finishOffer(); return; }
    if (!dirty()) { closeAll(); return; }
    askConfirm('Close without sending? Your details and this clip will be discarded.',
      'YES, CLOSE', function () { closeAll(); });
  }

  /* The visitor abandoned an offer. Keep nothing personal — the form
     was never submitted, so there is no consent to store anything. */
  function parkAbandoned() {
    if (offer) { dropBlob(offer.id); offer = null; }
    ui = null;
  }

  /* ==========================================================
     Submit + retry
     ========================================================== */

  function submitOffer() {
    if (!ui || ui.sending || ui.done || !offer) return;

    var er = checkEmail(ui.email.value);
    var pr = checkPhone(ui.phone.value);

    /* At least one, and each one given must be valid. */
    var bothEmpty = er.empty && pr.empty;
    var emailBad = !er.empty && !er.ok;
    var phoneBad = !pr.empty && !pr.ok;

    if (bothEmpty) {
      showFieldErr(ui.emailErr, ui.email, 'Enter an email or a phone number — one is enough.');
      showFieldErr(ui.phoneErr, ui.phone, 'Enter an email or a phone number — one is enough.');
      ui.email.focus();
      return;
    }
    showFieldErr(ui.emailErr, ui.email, emailBad ? er.msg : '');
    showFieldErr(ui.phoneErr, ui.phone, phoneBad ? pr.msg : '');
    if (emailBad) { ui.email.focus(); return; }
    if (phoneBad) { ui.phone.focus(); return; }

    if (!ui.consent.checked) {
      ui.consentBox.className = 'dlv-consent bad';
      ui.consent.focus();
      return;
    }

    var meta = offer.meta;
    var entry = {
      id: offer.id,
      time: meta.time || Date.now(),
      effect: String(meta.effect || 'unknown'),
      durationMs: meta.durationMs || 0,
      w: meta.w || 0,
      h: meta.h || 0,
      bytes: offer.blob.size,
      mime: offer.blob.type || 'video/webm',
      filename: filenameFor(meta),
      email: er.ok ? er.value : '',
      phone: pr.ok ? pr.value : '',
      emailMask: er.ok ? maskEmail(er.value) : '',
      phoneMask: pr.ok ? maskPhone(pr.value) : '',
      consentAt: Date.now(),
      status: 'pending',
      attempts: 0,
      lastError: '',
      offline: !CONFIG.endpoint,
      savedLocally: false,
      queuedAt: Date.now()
    };

    queue.unshift(entry);
    while (queue.length > MAX_ROWS) {
      var gone = queue.pop();
      if (gone) dropBlob(gone.id);
    }
    save();
    notify();
    ui.entry = entry;

    /* ---- OFFLINE MODE: no endpoint, so nothing can be sent ---- */
    if (!CONFIG.endpoint) {
      entry.savedLocally = saveLocal(offer.blob, entry.filename);
      save();
      ui.done = true;
      formDisabled(true);
      ui.drop.disabled = false;
      ui.drop.textContent = 'CLOSE';
      ui.drop.className = 'dlv-btn';
      ui.drop.onclick = function () { finishOffer(); };
      setStatus('hold', 'NOT SENT — SAVED HERE',
        (entry.savedLocally
          ? 'Your clip has been saved to this machine as ' + entry.filename + '. '
          : 'Your clip is held in this browser session. ') +
        'It has NOT been emailed or texted: this booth has no delivery server ' +
        'configured yet. Your request is in the queue (' + maskedOf(entry) +
        ') and the operator can send it. Ask them if you want it now.');
      return;
    }

    /* ---- ONLINE MODE ---- */
    startSend(entry, offer.blob, 1);
  }

  function showFieldErr(node, input, msg) {
    if (msg) {
      node.textContent = msg;
      node.className = 'dlv-err on';
      input.setAttribute('aria-invalid', 'true');
    } else {
      node.textContent = '';
      node.className = 'dlv-err';
      input.removeAttribute('aria-invalid');
    }
  }

  function maskedOf(entry) {
    var parts = [];
    if (entry.emailMask) parts.push(entry.emailMask);
    if (entry.phoneMask) parts.push(entry.phoneMask);
    return parts.join(' / ') || '—';
  }

  function buildForm(entry, blob) {
    var fd = new FormData();
    /* The browser sets the multipart boundary — never set
       Content-Type by hand or the server cannot parse this. */
    fd.append(CONFIG.uploadField, blob, entry.filename);
    fd.append('email', entry.email || '');
    fd.append('phone', entry.phone || '');
    fd.append('effect', entry.effect || '');
    fd.append('durationMs', String(entry.durationMs || 0));
    fd.append('width', String(entry.w || 0));
    fd.append('height', String(entry.h || 0));
    fd.append('recordedAt', String(entry.time || 0));
    fd.append('bytes', String(entry.bytes || 0));
    fd.append('mimeType', entry.mime || 'video/webm');
    fd.append('requestId', entry.id);      // stable across retries: de-dupe on this
    fd.append('consent', 'true');
    fd.append('consentAt', String(entry.consentAt || 0));
    fd.append('client', 'nikx-face-fx/delivery-1');
    return fd;
  }

  function backoffFor(attempt) {
    var d = CONFIG.retryDelayMs * Math.pow(2, Math.max(0, attempt - 1));
    return Math.min(d, 60000);
  }

  function maxAttempts() {
    var r = parseInt(CONFIG.retries, 10);
    if (!isFinite(r) || r < 0) r = 0;
    return r + 1;
  }

  /* One upload attempt. Resolves on 2xx, rejects with a real message
     on anything else — HTTP status, network error or abort. */
  function attemptUpload(entry, blob) {
    /* Minimal thenable so the .then().catch() chain below still works
       on a browser without fetch — it fails loudly rather than hanging. */
    if (typeof window.fetch !== 'function') {
      return {
        then: function () {
          return {
            'catch': function (f) {
              f(new Error('This browser cannot upload (no fetch support).'));
              return this;
            }
          };
        }
      };
    }
    var opts = { method: 'POST', body: buildForm(entry, blob), mode: 'cors', credentials: 'omit' };
    if (window.AbortController) {
      entry.ctl = new window.AbortController();
      opts.signal = entry.ctl.signal;
    }
    return window.fetch(CONFIG.endpoint, opts).then(function (res) {
      if (res.ok) return res;
      /* Surface the server's own words where it gives any. */
      return res.text().then(function (t) {
        var extra = (t || '').replace(/\s+/g, ' ').slice(0, 140);
        throw new Error('Server said ' + res.status + (extra ? ': ' + extra : '.'));
      }, function () {
        throw new Error('Server said ' + res.status + '.');
      });
    });
  }

  function startSend(entry, blob, attempt) {
    entry.busy = true;
    entry.attempts = attempt;
    entry.status = 'pending';
    save();

    var live = (ui && ui.entry === entry);
    if (live) {
      ui.sending = true;
      formDisabled(true);
      /* Allow cancelling — a hung upload must not trap a visitor. */
      ui.drop.disabled = false;
      ui.drop.textContent = 'CANCEL';
      ui.drop.className = 'dlv-btn danger';
      ui.drop.onclick = function () {
        if (entry.ctl) { try { entry.ctl.abort(); } catch (e) {} }
        entry.cancelled = true;
      };
      setStatus('busy', 'SENDING — ATTEMPT ' + attempt + ' OF ' + maxAttempts(),
        'Uploading ' + fmtBytes(entry.bytes) + ' to the delivery server. ' +
        'Nothing has been sent to you yet.', 'bar');
    }

    attemptUpload(entry, blob).then(function () {
      entry.busy = false;
      entry.ctl = null;
      entry.status = 'sent';
      entry.sentAt = Date.now();
      entry.lastError = '';
      /* Delivered — drop the raw personal data, keep only the mask
         so the queue can still show what happened. */
      entry.email = '';
      entry.phone = '';
      save();
      notify();
      dropBlob(entry.id);
      if (ui && ui.entry === entry) {
        ui.sending = false;
        ui.done = true;
        formDisabled(true);
        ui.drop.disabled = false;
        ui.drop.textContent = 'CLOSE';
        ui.drop.className = 'dlv-btn';
        ui.drop.onclick = function () { finishOffer(); };
        setStatus('ok', 'ACCEPTED BY THE SERVER',
          'The delivery server accepted your clip and will send the link to ' +
          maskedOf(entry) + '. If it does not arrive, ask the operator to check the queue.');
      } else {
        renderQueueIfOpen();
      }
    })['catch'](function (err) {
      entry.busy = false;
      entry.ctl = null;
      var cancelled = entry.cancelled;
      entry.cancelled = false;
      var msg = cancelled ? 'Cancelled.' :
                (err && err.message ? err.message : 'Network error.');
      entry.lastError = msg;

      var canRetry = !cancelled && attempt < maxAttempts();
      if (canRetry) {
        var wait = backoffFor(attempt);
        entry.status = 'pending';
        save();
        if (ui && ui.entry === entry) {
          countdown(entry, wait, msg, attempt, blob);
        } else {
          entry.timer = setTimeout(function () { startSend(entry, blob, attempt + 1); }, wait);
        }
        return;
      }

      entry.status = 'failed';
      save();
      notify();
      if (ui && ui.entry === entry) {
        ui.sending = false;
        showFailure(entry, blob, msg);
      } else {
        renderQueueIfOpen();
      }
    });
  }

  /* Visible wait between attempts — never a silent stall. */
  function countdown(entry, wait, msg, attempt, blob) {
    var left = Math.ceil(wait / 1000);
    function tick() {
      if (!ui || ui.entry !== entry) return;
      setStatus('bad', 'ATTEMPT ' + attempt + ' FAILED',
        msg + ' Retrying in ' + left + 's (attempt ' + (attempt + 1) +
        ' of ' + maxAttempts() + '). Nothing has been sent yet.');
      left--;
      if (left < 0) {
        clearInterval(entry.timer);
        startSend(entry, blob, attempt + 1);
      }
    }
    clearInterval(entry.timer);
    tick();
    entry.timer = setInterval(tick, 1000);
  }

  function showFailure(entry, blob, msg) {
    formDisabled(true);
    setStatus('bad', 'NOT SENT',
      msg + ' Your clip was NOT delivered. It is still on this machine for now — ' +
      'retry, download it, or ask the operator.');

    /* Rebuild the footer around the failure. */
    ui.send.textContent = 'RETRY SENDING';
    ui.send.disabled = false;
    ui.send.onclick = function () {
      entry.status = 'pending';
      save(); notify();
      startSend(entry, blob, 1);
    };
    ui.save.disabled = false;
    ui.save.textContent = 'DOWNLOAD IT INSTEAD';
    ui.save.onclick = function () {
      saveLocal(blob, entry.filename);
      announce('Clip saved to this machine.');
    };
    ui.drop.disabled = false;
    ui.drop.textContent = 'CLOSE';
    ui.drop.className = 'dlv-btn';
    ui.drop.onclick = function () { finishOffer(); };
  }

  /* Close an offer that reached a terminal state. The blob stays in
     the session store so the queue can retry or download it. */
  function finishOffer() {
    offer = null;
    ui = null;
    teardown();
    drain();
  }

  /* ==========================================================
     Queue view
     ========================================================== */

  function openQueue() {
    if (view === 'offer') { wantQueue = true; return; }   // never stack
    if (view === 'queue') return;
    lastFocus = document.activeElement;
    view = 'queue';
    mountScrim(true);
    renderQueue();
  }

  function renderQueueIfOpen() {
    if (view === 'queue') renderQueue();
  }

  function renderQueue() {
    if (!modal) return;
    modal.innerHTML = '';

    live = el('div', 'dlv-sr');
    live.setAttribute('role', 'status');
    live.setAttribute('aria-live', 'polite');
    modal.appendChild(live);

    var n = pendingCount();
    modal.appendChild(head('Sends', 'NIKX', n + ' pending'));

    var body = el('div', 'dlv-body');
    modal.appendChild(body);

    body.appendChild(el('p', 'dlv-note',
      CONFIG.endpoint
        ? 'Requests waiting for the delivery server at ' + CONFIG.endpoint + '.'
        : 'No delivery server is configured, so nothing here has been sent. ' +
          'Clips were saved to this machine; the operator can send them by hand. ' +
          'Set CONFIG.endpoint in delivery.js to enable real delivery.'));

    if (!storageOK) {
      body.appendChild(el('p', 'dlv-note warn',
        'Browser storage is unavailable, so this queue lives in memory only ' +
        'and will vanish on reload.'));
    }

    if (!queue.length) {
      body.appendChild(el('div', 'dlv-empty', 'NOTHING QUEUED'));
    } else {
      var list = el('ul', 'dlv-list');
      for (var i = 0; i < queue.length; i++) list.appendChild(queueRow(queue[i]));
      body.appendChild(list);
    }

    var foot = el('div', 'dlv-foot');

    var confirmBox = el('div', 'dlv-confirm');
    var confirmMsg = el('p', 'dlv-confirmMsg',
      'Delete every entry, including the contact details stored with them? ' +
      'This cannot be undone.');
    var confirmRow = el('div', 'dlv-btnRow');
    var yes = el('button', 'dlv-btn primary', 'YES, CLEAR ALL');
    var no = el('button', 'dlv-btn', 'KEEP THEM');
    yes.type = 'button'; no.type = 'button';
    confirmRow.appendChild(yes); confirmRow.appendChild(no);
    confirmBox.appendChild(confirmMsg); confirmBox.appendChild(confirmRow);
    foot.appendChild(confirmBox);

    var row = el('div', 'dlv-btnRow');
    var clear = el('button', 'dlv-btn danger', 'CLEAR ALL PENDING');
    var close = el('button', 'dlv-btn', 'CLOSE');
    clear.type = 'button'; close.type = 'button';
    clear.disabled = !queue.length;
    row.appendChild(clear); row.appendChild(close);
    foot.appendChild(row);
    modal.appendChild(foot);

    clear.addEventListener('click', function () {
      confirmBox.className = 'dlv-confirm on';
      yes.focus();
    });
    no.addEventListener('click', function () {
      confirmBox.className = 'dlv-confirm';
      clear.focus();
    });
    yes.addEventListener('click', function () {
      for (var i = 0; i < queue.length; i++) {
        var e = queue[i];
        if (e.timer) { clearTimeout(e.timer); clearInterval(e.timer); }
        if (e.ctl) { try { e.ctl.abort(); } catch (x) {} }
        dropBlob(e.id);
      }
      queue = [];
      save();
      notify();
      announce('Queue cleared. All stored contact details deleted.');
      renderQueue();
    });
    close.addEventListener('click', function () { teardown(); drain(); });

    setTimeout(function () { try { close.focus(); } catch (e) {} }, 0);
  }

  function queueRow(entry) {
    var li = el('li', 'dlv-item');

    var main = el('div', 'dlv-itemMain');
    var top = el('div', 'dlv-itemTop');
    top.appendChild(el('span', null, fmtTime(entry.time)));
    top.appendChild(el('span', null, entry.effect || '—'));
    top.appendChild(el('span', null, fmtDur(entry.durationMs) + ' · ' + fmtBytes(entry.bytes)));
    top.appendChild(el('span', 'dlv-pill ' + entry.status, entry.status));
    main.appendChild(top);

    main.appendChild(el('p', 'dlv-contact', maskedOf(entry)));

    var why = '';
    if (entry.status === 'expired') {
      why = 'The video for this request is gone — clips only live in memory for ' +
            'one browser session. ' +
            (entry.savedLocally
              ? 'A copy was saved to this machine and can be sent by hand. '
              : '') +
            'To queue it again the visitor has to re-record.';
    } else if (entry.status === 'failed') {
      why = 'Not sent. ' + (entry.lastError || 'Unknown error.');
    } else if (entry.status === 'pending' && entry.busy) {
      why = 'Uploading now, attempt ' + entry.attempts + '.';
    } else if (entry.status === 'pending' && !CONFIG.endpoint) {
      why = 'Held here. No delivery server is configured, so nothing was sent.';
    } else if (entry.status === 'pending') {
      why = 'Waiting to be sent.';
    } else if (entry.status === 'sent') {
      why = 'Accepted by the delivery server. Contact details have been deleted from this machine.';
    }
    if (why) main.appendChild(el('p', 'dlv-why', why));
    li.appendChild(main);

    var acts = el('div', 'dlv-itemActions');
    var haveBlob = !!blobs[entry.id];

    if (haveBlob && (entry.status === 'failed' || entry.status === 'pending') &&
        CONFIG.endpoint && !entry.busy) {
      var retry = el('button', 'dlv-mini', 'RETRY');
      retry.type = 'button';
      retry.addEventListener('click', function () {
        startSend(entry, blobs[entry.id].blob, 1);
        renderQueue();
      });
      acts.appendChild(retry);
    }

    if (haveBlob) {
      var dl = el('button', 'dlv-mini', 'SAVE');
      dl.type = 'button';
      dl.addEventListener('click', function () {
        saveLocal(blobs[entry.id].blob, entry.filename);
        entry.savedLocally = true;
        save();
        announce('Clip saved to this machine.');
      });
      acts.appendChild(dl);
    }

    /* Two-step delete, in-place — no native confirm() on a kiosk. */
    var del = el('button', 'dlv-mini', 'DELETE');
    del.type = 'button';
    var armed = false, armTimer = null;
    del.addEventListener('click', function () {
      if (!armed) {
        armed = true;
        del.textContent = 'CONFIRM?';
        armTimer = setTimeout(function () {
          armed = false; del.textContent = 'DELETE';
        }, 5000);
        return;
      }
      clearTimeout(armTimer);
      if (entry.timer) { clearTimeout(entry.timer); clearInterval(entry.timer); }
      if (entry.ctl) { try { entry.ctl.abort(); } catch (x) {} }
      for (var i = 0; i < queue.length; i++) {
        if (queue[i] === entry) { queue.splice(i, 1); break; }
      }
      dropBlob(entry.id);              // and the video with it
      save();                          // rewrites storage without the personal data
      notify();
      announce('Entry deleted, including the stored contact details.');
      renderQueue();
    });
    acts.appendChild(del);

    li.appendChild(acts);
    return li;
  }

  /* ==========================================================
     Boot
     ========================================================== */

  function restore() {
    var rows = load(), out = [], i;
    for (i = 0; i < rows.length; i++) {
      var e = rows[i];
      if (!e || typeof e !== 'object' || !e.id) continue;
      e.busy = false; e.ctl = null; e.timer = null;
      /* Blobs never survive a reload, so anything that still owed a
         delivery can no longer be delivered. Say expired, not failed. */
      if (e.status === 'pending' || e.status === 'failed' || e.status === 'sending') {
        e.status = 'expired';
      }
      /* Belt and braces: an entry that reached 'sent' should carry no
         raw contact details. Scrub any that a previous version left. */
      if (e.status === 'sent') { e.email = ''; e.phone = ''; }
      out.push(e);
    }
    queue = out.slice(0, MAX_ROWS);
    if (queue.length !== rows.length) save();
  }

  restore();

  /* ==========================================================
     Public API
     ========================================================== */
  window.Delivery = {
    offer: function (blob, meta) {
      try {
        if (!blob) return;
        openOffer(blob, meta || {});
      } catch (e) {
        if (window.console) console.error('Delivery.offer failed:', e);
      }
    },

    open: function () {
      try { openQueue(); }
      catch (e) { if (window.console) console.error('Delivery.open failed:', e); }
    },

    pending: function () {
      return pendingCount();
    },

    /* Assigned by the host if it wants the count. Left as a no-op so
       calling it is always safe. */
    onChange: null,

    /* Exposed for the operator/console only — not part of the contract. */
    config: CONFIG
  };

  /* Report the restored count once the host has had a chance to
     assign onChange. */
  setTimeout(notify, 0);

}(window, document));
