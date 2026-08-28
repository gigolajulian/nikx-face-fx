'use strict';
/* ============================================================
   NIKX face fx — snapshot gallery
   Zero dependencies. Plain browser JS, loaded via <script src>.

   Exposes exactly one global: window.Gallery
     Gallery.add(blob, meta)  meta = {effect, w, h, time}
     Gallery.open()
     Gallery.close()
     Gallery.count()  -> Number
   The host may assign Gallery.onChange = function(n){}; we only call it.

   Storage: shots live in memory as object URLs and are mirrored into
   IndexedDB ("nikx-gallery" / store "shots") so a reload or crash during a
   long booth session does not lose the strip. IndexedDB is strictly a
   mirror: if it is unavailable (private mode, blocked, quota) everything
   still works, memory-only.
   ============================================================ */

(function () {

  /* ---------------------------------------------------------------- *
   * Constants
   * ---------------------------------------------------------------- */

  var DB_NAME  = 'nikx-gallery';
  var DB_STORE = 'shots';
  var DB_VER   = 1;

  var MAX_SHOTS   = 200;   /* hard cap; oldest are dropped past this */
  var PRINT_WAIT  = 15000; /* ms before we print anyway (never hang) */
  var DL_SPACING  = 350;   /* ms between queued downloads */

  var PER_PAGE = { one: 1, two: 2, four: 4, contact: 12 };

  /* ---------------------------------------------------------------- *
   * State
   * ---------------------------------------------------------------- */

  /* shots[] is OLDEST FIRST. The grid renders it reversed (newest first). */
  var shots = [];
  var selected = {};        /* id -> true */
  var isOpen = false;
  var built = false;
  var seq = 0;              /* monotonic ordering key, mirrored to IndexedDB */
  var idc = 0;              /* id uniquifier for same-millisecond adds */
  var renderQueued = false;
  var printing = false;     /* guards against double print invocation */
  var lightIndex = -1;      /* index into the *displayed* order, -1 = closed */
  var lastFocus = null;

  var el = {};              /* cached DOM refs, filled by build() */
  var noticeTimer = null;

  /* ---------------------------------------------------------------- *
   * Small helpers
   * ---------------------------------------------------------------- */

  function newId() {
    idc = (idc + 1) % 100000;
    return 's' + Date.now().toString(36) + '-' + idc.toString(36) +
           '-' + Math.floor(Math.random() * 1e6).toString(36);
  }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  function clockOf(t) {
    var d = new Date(t || Date.now());
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  function fileNameOf(s) {
    var d = new Date(s.time || Date.now());
    var st = d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '-' +
             pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
    return 'nikx-' + String(s.effect || 'shot').replace(/[^\w-]+/g, '') + '-' + st + '.png';
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function elem(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function displayed() {
    /* newest first */
    return shots.slice().reverse();
  }

  function byId(id) {
    for (var i = 0; i < shots.length; i++) if (shots[i].id === id) return shots[i];
    return null;
  }

  function selectedShots() {
    /* keep display order (newest first) so print/download order is predictable */
    return displayed().filter(function (s) { return !!selected[s.id]; });
  }

  function selectedCount() {
    var n = 0;
    for (var k in selected) if (selected[k]) n++;
    return n;
  }

  function notifyCount() {
    try {
      if (typeof window.Gallery.onChange === 'function') {
        window.Gallery.onChange(shots.length);
      }
    } catch (err) { /* host handler blew up; not our problem to propagate */ }
  }

  function notice(msg) {
    if (!el.notice) return;
    el.notice.textContent = msg;
    el.notice.classList.remove('gal-hide');
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(function () {
      el.notice.classList.add('gal-hide');
    }, 4200);
  }

  /* ---------------------------------------------------------------- *
   * IndexedDB mirror
   * All access goes through withStore(), which resolves with null when the
   * database is unavailable so every call site degrades to memory-only.
   * ---------------------------------------------------------------- */

  var dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve) {
      var req;
      try {
        if (!window.indexedDB) return resolve(null);
        req = window.indexedDB.open(DB_NAME, DB_VER);
      } catch (err) {
        return resolve(null);            /* private mode / disabled storage */
      }
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(DB_STORE)) {
          var st = db.createObjectStore(DB_STORE, { keyPath: 'id' });
          st.createIndex('seq', 'seq', { unique: false });
        }
      };
      req.onsuccess = function () {
        var db = req.result;
        db.onversionchange = function () { try { db.close(); } catch (e) {} };
        resolve(db);
      };
      req.onerror   = function () { resolve(null); };
      req.onblocked = function () { resolve(null); };
      /* Some engines never fire any event when storage is walled off. */
      setTimeout(function () { resolve(null); }, 4000);
    });
    return dbPromise;
  }

  function withStore(mode, fn) {
    return openDB().then(function (db) {
      if (!db) return null;
      return new Promise(function (resolve) {
        var tx, store;
        try {
          tx = db.transaction(DB_STORE, mode);
          store = tx.objectStore(DB_STORE);
        } catch (err) { return resolve(null); }
        var out = null;
        try { out = fn(store); } catch (err) { /* ignore */ }
        tx.oncomplete = function () { resolve(out && out.result !== undefined ? out.result : out); };
        tx.onerror    = function () { resolve(null); };
        tx.onabort    = function () { resolve(null); };
      });
    })['catch'](function () { return null; });
  }

  function dbPut(s) {
    return withStore('readwrite', function (store) {
      store.put({
        id: s.id, seq: s.seq, blob: s.blob,
        effect: s.effect, w: s.w, h: s.h, time: s.time
      });
    });
  }

  function dbDelete(id) {
    return withStore('readwrite', function (store) { store['delete'](id); });
  }

  function dbLoadAll() {
    return withStore('readonly', function (store) { return store.getAll ? store.getAll() : null; })
      .then(function (rows) { return rows || []; })
      ['catch'](function () { return []; });
  }

  /* ---------------------------------------------------------------- *
   * Shot lifecycle
   * ---------------------------------------------------------------- */

  function makeShot(blob, meta, id, seqNo) {
    meta = meta || {};
    var url = '';
    try { url = URL.createObjectURL(blob); } catch (err) { url = ''; }
    return {
      id:     id || newId(),
      seq:    typeof seqNo === 'number' ? seqNo : (++seq),
      blob:   blob,
      url:    url,
      effect: meta.effect || 'shot',
      w:      meta.w || 0,
      h:      meta.h || 0,
      time:   meta.time || Date.now(),
      broken: false
    };
  }

  function dropShot(s, persist) {
    if (!s) return;
    if (s.url) { try { URL.revokeObjectURL(s.url); } catch (err) {} }
    s.url = '';
    delete selected[s.id];
    var i = shots.indexOf(s);
    if (i >= 0) shots.splice(i, 1);
    if (persist !== false) dbDelete(s.id);
  }

  function enforceCap() {
    var dropped = 0;
    while (shots.length > MAX_SHOTS) { dropShot(shots[0], true); dropped++; }
    if (dropped) {
      notice('Gallery is full at ' + MAX_SHOTS + ' shots — dropped the ' +
             dropped + ' oldest. Print or download before they scroll off.');
    }
    return dropped;
  }

  /* ---------------------------------------------------------------- *
   * Public: add
   * ---------------------------------------------------------------- */

  function add(blob, meta) {
    if (!blob) return null;
    var s = makeShot(blob, meta);
    shots.push(s);
    enforceCap();
    dbPut(s);                 /* fire and forget; IndexedDB serialises writes */
    notifyCount();
    if (isOpen) scheduleRender();
    return s.id;
  }

  /* ---------------------------------------------------------------- *
   * Shell construction (built once, lazily)
   * ---------------------------------------------------------------- */

  function root() {
    var r = document.getElementById('galleryRoot');
    if (!r) {
      /* The host owns index.html; if the mount point is missing we create
         one rather than fail, so the module is still usable. */
      r = document.createElement('div');
      r.id = 'galleryRoot';
      if (document.body) document.body.appendChild(r);
    }
    return r;
  }

  function build() {
    if (built) return;
    var r = root();
    if (!r) return;
    built = true;

    var wrap = elem('div', 'gal-wrap gal-hide');
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    wrap.setAttribute('aria-label', 'Snapshot gallery');

    /* ---- header ---- */
    var head = elem('header', 'gal-head');
    var titleWrap = elem('div', 'gal-titleWrap');
    titleWrap.appendChild(elem('span', 'gal-title', 'GALLERY'));
    el.count = elem('span', 'gal-count', '0 SHOTS');
    titleWrap.appendChild(el.count);
    head.appendChild(titleWrap);

    var headActs = elem('div', 'gal-headActs');
    el.allBtn = elem('button', 'gal-btn', 'SELECT ALL');
    el.allBtn.type = 'button';
    el.allBtn.addEventListener('click', toggleAll);
    headActs.appendChild(el.allBtn);

    var closeBtn = elem('button', 'gal-btn gal-close', 'CLOSE ×');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Close gallery');
    closeBtn.addEventListener('click', function () { close(); });
    headActs.appendChild(closeBtn);
    head.appendChild(headActs);
    wrap.appendChild(head);

    /* ---- notice strip ---- */
    el.notice = elem('div', 'gal-notice gal-hide');
    el.notice.setAttribute('role', 'status');
    wrap.appendChild(el.notice);

    /* ---- body ---- */
    el.body = elem('div', 'gal-body');
    el.grid = elem('div', 'gal-grid');
    el.body.appendChild(el.grid);
    el.empty = elem('div', 'gal-empty gal-hide');
    el.empty.appendChild(elem('p', 'gal-emptyTitle', 'NO SNAPSHOTS YET'));
    el.empty.appendChild(elem('p', 'gal-emptyText',
      'Press the SNAPSHOT button — or the spacebar — to capture a still. ' +
      'Shots collect here so you can pick the good ones and send them to the copier.'));
    el.body.appendChild(el.empty);
    wrap.appendChild(el.body);

    /* ---- footer ---- */
    var foot = elem('footer', 'gal-foot');

    var selLine = elem('div', 'gal-selLine');
    el.selCount = elem('span', 'gal-selCount', '0 SELECTED');
    selLine.appendChild(el.selCount);
    foot.appendChild(selLine);

    /* print layout options */
    var opts = elem('div', 'gal-opts');
    opts.appendChild(elem('span', 'gal-optLabel', 'LAYOUT'));
    el.layoutBtns = {};
    var layouts = [
      ['one', '1 / PAGE'], ['two', '2 / PAGE'],
      ['four', '4 / PAGE'], ['contact', 'CONTACT SHEET']
    ];
    layouts.forEach(function (pair) {
      var b = elem('button', 'gal-seg', pair[1]);
      b.type = 'button';
      b.setAttribute('aria-pressed', pair[0] === 'one' ? 'true' : 'false');
      b.addEventListener('click', function () { setLayout(pair[0]); });
      el.layoutBtns[pair[0]] = b;
      opts.appendChild(b);
    });
    el.layout = 'one';
    el.layoutBtns.one.classList.add('on');

    var capLab = elem('label', 'gal-check');
    el.capChk = document.createElement('input');
    el.capChk.type = 'checkbox';
    el.capChk.checked = true;
    capLab.appendChild(el.capChk);
    capLab.appendChild(elem('span', null, 'Include caption'));
    opts.appendChild(capLab);
    foot.appendChild(opts);

    /* primary actions */
    var acts = elem('div', 'gal-acts');
    el.printBtn = elem('button', 'gal-act gal-primary', 'PRINT SELECTED');
    el.printBtn.type = 'button';
    el.printBtn.addEventListener('click', printSelected);
    acts.appendChild(el.printBtn);

    el.dlBtn = elem('button', 'gal-act', 'DOWNLOAD SELECTED');
    el.dlBtn.type = 'button';
    el.dlBtn.addEventListener('click', downloadSelected);
    acts.appendChild(el.dlBtn);

    el.delBtn = elem('button', 'gal-act gal-danger', 'DELETE SELECTED');
    el.delBtn.type = 'button';
    el.delBtn.addEventListener('click', deleteSelected);
    acts.appendChild(el.delBtn);
    foot.appendChild(acts);

    wrap.appendChild(foot);

    /* ---- lightbox ---- */
    el.light = elem('div', 'gal-light gal-hide');
    var lbar = elem('div', 'gal-lightBar');
    el.lightMeta = elem('span', 'gal-lightMeta', '');
    lbar.appendChild(el.lightMeta);
    var lclose = elem('button', 'gal-btn', 'CLOSE ×');
    lclose.type = 'button';
    lclose.addEventListener('click', closeLight);
    lbar.appendChild(lclose);
    el.light.appendChild(lbar);

    var lstage = elem('div', 'gal-lightStage');
    el.lightPrev = elem('button', 'gal-nav gal-navPrev', '‹');
    el.lightPrev.type = 'button';
    el.lightPrev.setAttribute('aria-label', 'Previous shot');
    el.lightPrev.addEventListener('click', function () { stepLight(-1); });
    el.lightImg = document.createElement('img');
    el.lightImg.className = 'gal-lightImg';
    el.lightImg.alt = '';
    el.lightNext = elem('button', 'gal-nav gal-navNext', '›');
    el.lightNext.type = 'button';
    el.lightNext.setAttribute('aria-label', 'Next shot');
    el.lightNext.addEventListener('click', function () { stepLight(1); });
    lstage.appendChild(el.lightPrev);
    lstage.appendChild(el.lightImg);
    lstage.appendChild(el.lightNext);
    el.light.appendChild(lstage);

    /* click the backdrop (not the image) to leave */
    el.light.addEventListener('click', function (ev) {
      if (ev.target === el.light || ev.target === lstage) closeLight();
    });
    wrap.appendChild(el.light);

    r.appendChild(wrap);
    el.wrap = wrap;
  }

  /* ---------------------------------------------------------------- *
   * Rendering
   * ---------------------------------------------------------------- */

  function scheduleRender() {
    /* Rapid add() bursts must not re-render the grid once per shot.
       rAF coalesces nicely while the tab is visible but never fires while
       it is hidden, so a timer backstop runs whichever comes first. */
    if (renderQueued) return;
    renderQueued = true;
    function flush() {
      if (!renderQueued) return;
      renderQueued = false;
      render();
    }
    if (window.requestAnimationFrame) window.requestAnimationFrame(flush);
    setTimeout(flush, 250);
  }

  function render() {
    if (!built) return;
    var list = displayed();

    el.count.textContent = shots.length + (shots.length === 1 ? ' SHOT' : ' SHOTS');

    var keepScroll = el.body.scrollTop;
    el.grid.textContent = '';

    if (!list.length) {
      el.empty.classList.remove('gal-hide');
      el.grid.classList.add('gal-hide');
    } else {
      el.empty.classList.add('gal-hide');
      el.grid.classList.remove('gal-hide');
      for (var i = 0; i < list.length; i++) el.grid.appendChild(tile(list[i], i));
    }
    el.body.scrollTop = keepScroll;

    syncActions();
  }

  function tile(s, index) {
    var t = elem('div', 'gal-tile');
    t.setAttribute('data-id', s.id);
    t.setAttribute('role', 'button');
    t.tabIndex = 0;
    t.setAttribute('aria-pressed', selected[s.id] ? 'true' : 'false');
    if (selected[s.id]) t.classList.add('on');

    var frame = elem('div', 'gal-frame');
    if (s.url) {
      var img = document.createElement('img');
      img.className = 'gal-thumb';
      img.alt = s.effect + ' snapshot';
      img.decoding = 'async';
      img.addEventListener('error', function () {
        /* A blob that will not decode still needs to be deletable. */
        s.broken = true;
        frame.textContent = '';
        frame.appendChild(elem('div', 'gal-broken', 'UNREADABLE'));
      });
      img.src = s.url;
      frame.appendChild(img);
    } else {
      frame.appendChild(elem('div', 'gal-broken', 'UNREADABLE'));
    }

    var badge = elem('span', 'gal-badge', '✓');
    badge.setAttribute('aria-hidden', 'true');
    frame.appendChild(badge);

    /* tile-level tools: these must never toggle selection */
    var tools = elem('div', 'gal-tools');

    var expand = elem('button', 'gal-tool', '⤢');
    expand.type = 'button';
    expand.title = 'Expand';
    expand.setAttribute('aria-label', 'Expand shot');
    expand.addEventListener('click', function (ev) {
      ev.stopPropagation(); openLight(index);
    });
    tools.appendChild(expand);

    var dl = elem('button', 'gal-tool', '↓');
    dl.type = 'button';
    dl.title = 'Download';
    dl.setAttribute('aria-label', 'Download shot');
    dl.addEventListener('click', function (ev) {
      ev.stopPropagation(); downloadOne(s);
    });
    tools.appendChild(dl);

    var del = elem('button', 'gal-tool gal-toolDanger', '×');
    del.type = 'button';
    del.title = 'Delete';
    del.setAttribute('aria-label', 'Delete shot');
    del.addEventListener('click', function (ev) {
      ev.stopPropagation();
      if (window.confirm('Delete this shot? This cannot be undone.')) {
        dropShot(s, true);
        notifyCount();
        render();
      }
    });
    tools.appendChild(del);
    frame.appendChild(tools);

    t.appendChild(frame);

    var meta = elem('div', 'gal-meta');
    meta.appendChild(elem('span', 'gal-fx', String(s.effect).toUpperCase()));
    meta.appendChild(elem('span', 'gal-time', clockOf(s.time)));
    t.appendChild(meta);

    t.addEventListener('click', function () { toggleSelect(s.id); });
    t.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault(); toggleSelect(s.id);
      }
    });

    return t;
  }

  function syncActions() {
    var n = selectedCount();
    el.selCount.textContent = n + ' SELECTED';
    var none = n === 0;
    el.printBtn.disabled = none;
    el.dlBtn.disabled = none;
    el.delBtn.disabled = none;
    el.allBtn.textContent = (shots.length && n === shots.length) ? 'SELECT NONE' : 'SELECT ALL';
    el.allBtn.disabled = !shots.length;
  }

  /* ---------------------------------------------------------------- *
   * Selection
   * ---------------------------------------------------------------- */

  function toggleSelect(id) {
    if (selected[id]) delete selected[id]; else selected[id] = true;
    var t = el.grid.querySelector('[data-id="' + id + '"]');
    if (t) {
      t.classList.toggle('on', !!selected[id]);
      t.setAttribute('aria-pressed', selected[id] ? 'true' : 'false');
    }
    syncActions();
  }

  function toggleAll() {
    if (selectedCount() === shots.length && shots.length) {
      selected = {};
    } else {
      selected = {};
      shots.forEach(function (s) { selected[s.id] = true; });
    }
    render();
  }

  /* ---------------------------------------------------------------- *
   * Download
   * ---------------------------------------------------------------- */

  function downloadOne(s) {
    if (!s || !s.url) return;
    var a = document.createElement('a');
    a.href = s.url;
    a.download = fileNameOf(s);
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  function downloadSelected() {
    var list = selectedShots();
    if (!list.length) return;
    /* Browsers throttle bursts of programmatic downloads; space them out. */
    var i = 0;
    (function next() {
      if (i >= list.length) return;
      downloadOne(list[i++]);
      setTimeout(next, DL_SPACING);
    })();
    notice('Saving ' + list.length + ' file' + (list.length === 1 ? '' : 's') + '…');
  }

  /* ---------------------------------------------------------------- *
   * Delete
   * ---------------------------------------------------------------- */

  function deleteSelected() {
    var list = selectedShots();
    if (!list.length) return;
    if (!window.confirm('Delete ' + list.length + ' selected shot' +
        (list.length === 1 ? '' : 's') + '? This cannot be undone.')) return;
    list.forEach(function (s) { dropShot(s, true); });
    selected = {};
    notifyCount();
    render();
  }

  /* ---------------------------------------------------------------- *
   * Lightbox
   * ---------------------------------------------------------------- */

  function openLight(index) {
    var list = displayed();
    if (!list.length) return;
    lightIndex = Math.max(0, Math.min(index, list.length - 1));
    paintLight();
    el.light.classList.remove('gal-hide');
  }

  function paintLight() {
    var list = displayed();
    if (lightIndex < 0 || lightIndex >= list.length) return closeLight();
    var s = list[lightIndex];
    el.lightImg.src = s.url || '';
    el.lightImg.alt = s.effect + ' snapshot';
    el.lightMeta.textContent = String(s.effect).toUpperCase() + '  ·  ' +
      clockOf(s.time) + (s.w && s.h ? '  ·  ' + s.w + '×' + s.h : '') +
      '  ·  ' + (lightIndex + 1) + '/' + list.length;
  }

  function stepLight(dir) {
    var list = displayed();
    if (!list.length) return closeLight();
    lightIndex = (lightIndex + dir + list.length) % list.length;
    paintLight();
  }

  function lightOpen() { return el.light && !el.light.classList.contains('gal-hide'); }

  function closeLight() {
    if (!el.light) return;
    el.light.classList.add('gal-hide');
    el.lightImg.removeAttribute('src');
    lightIndex = -1;
  }

  /* ---------------------------------------------------------------- *
   * Printing
   *
   * "Send to the copier" is the browser print dialog. We build a dedicated,
   * self-contained document inside a hidden iframe, wait for every image to
   * actually finish loading and decoding (printing early yields blank
   * pages), then print the iframe.
   * ---------------------------------------------------------------- */

  function printCSS(perPage, caption) {
    var cols = (perPage === 4) ? 2 : (perPage === 12 ? 4 : 1);
    var rows = (perPage === 4) ? 2 : (perPage === 12 ? 3 : perPage);
    return [
      '@page { size: A4; margin: 10mm; }',
      'html, body { margin:0; padding:0; background:#fff; color:#000; }',
      'body { font-family: ui-monospace, "SFMono-Regular", "Cascadia Mono",',
      '  "Segoe UI Mono", Menlo, Consolas, monospace; }',
      '* { -webkit-print-color-adjust: exact; print-color-adjust: exact;',
      '    color-adjust: exact; box-sizing: border-box; }',
      /* A4 minus 10mm margins top and bottom. */
      '.pg { width:100%; height:277mm; display:grid; gap:6mm;',
      '  grid-template-columns: repeat(' + cols + ', 1fr);',
      '  grid-template-rows: repeat(' + rows + ', 1fr);',
      '  page-break-after: always; break-after: page; }',
      '.pg:last-child { page-break-after: auto; break-after: auto; }',
      '.cell { display:flex; flex-direction:column; align-items:center;',
      '  justify-content:center; min-height:0; min-width:0; overflow:hidden;',
      '  page-break-inside: avoid; break-inside: avoid; }',
      '.cell img { max-width:100%; max-height:100%; width:auto; height:auto;',
      '  object-fit:contain; display:block; }',
      '.cap { margin-top:2.5mm; font-size:' + (perPage >= 12 ? '6.5pt' : '8pt') + ';',
      '  letter-spacing:0.08em; text-transform:uppercase; color:#000;',
      '  text-align:center; }',
      caption ? '' : '.cap { display:none; }'
    ].join('\n');
  }

  function printHTML(list, perPage, caption) {
    var pages = [];
    for (var i = 0; i < list.length; i += perPage) pages.push(list.slice(i, i + perPage));

    var body = pages.map(function (page) {
      var cells = page.map(function (s) {
        var cap = caption
          ? '<div class="cap">' + esc(String(s.effect).toUpperCase()) + ' &middot; ' +
            esc(clockOf(s.time)) + '</div>'
          : '';
        return '<div class="cell"><img data-shot="' + esc(s.id) + '" src="' +
               esc(s.url) + '" alt="">' + cap + '</div>';
      }).join('');
      return '<section class="pg">' + cells + '</section>';
    }).join('');

    return '<!doctype html><html><head><meta charset="utf-8">' +
           '<title>NIKX snapshots</title><style>' + printCSS(perPage, caption) +
           '</style></head><body>' + body + '</body></html>';
  }

  /* Resolve once every image has loaded, decoded, or definitively failed.
     A hard timeout guarantees we never leave the user staring at nothing. */
  function waitForImages(doc, timeoutMs) {
    return new Promise(function (resolve) {
      var imgs = doc.images ? Array.prototype.slice.call(doc.images) : [];
      if (!imgs.length) return resolve();
      var pending = imgs.length, finished = false;

      var timer = setTimeout(finish, timeoutMs);
      function finish() {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve();
      }
      function settle() { if (--pending <= 0) finish(); }

      imgs.forEach(function (img) {
        var done = false, retried = false;
        function once() { if (done) return; done = true; settle(); }

        function onLoad() {
          /* decode() forces rasterisation, which Chromium otherwise defers
             past the print snapshot on large PNGs. */
          if (img.decode) { img.decode().then(once, once); } else { once(); }
        }
        function onError() {
          if (!retried) {
            retried = true;
            /* Object URLs minted in the parent document can be refused in
               some file:// / sandboxed contexts. Fall back to a data URL. */
            var s = byId(img.getAttribute('data-shot'));
            if (s && s.blob && window.FileReader) {
              var fr = new FileReader();
              fr.onload = function () { img.src = fr.result; };
              fr.onerror = once;
              try { fr.readAsDataURL(s.blob); return; } catch (e) { /* fall through */ }
            }
          }
          once();
        }

        if (img.complete && img.naturalWidth) { onLoad(); return; }
        img.addEventListener('load', onLoad);
        img.addEventListener('error', onError);
      });
    });
  }

  function setLayout(key) {
    el.layout = key;
    for (var k in el.layoutBtns) {
      var on = (k === key);
      el.layoutBtns[k].classList.toggle('on', on);
      el.layoutBtns[k].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }

  function printSelected() {
    if (printing) return;                       /* double-invocation guard */
    var list = selectedShots().filter(function (s) { return !!s.url && !s.broken; });
    if (!list.length) { notice('Nothing printable selected.'); return; }

    printing = true;
    el.printBtn.disabled = true;
    var restore = el.printBtn.textContent;
    el.printBtn.textContent = 'PREPARING…';

    var perPage = PER_PAGE[el.layout] || 1;
    var caption = !!el.capChk.checked;

    var ifr = document.createElement('iframe');
    ifr.setAttribute('aria-hidden', 'true');
    ifr.title = 'print';
    /* Off-screen but still laid out at roughly A4 (96dpi) — a display:none
       or 1px iframe can be laid out at zero width by some engines, which
       is exactly how blank pages happen. */
    ifr.style.cssText = 'position:fixed;left:-10000px;top:0;width:794px;height:1123px;' +
                        'border:0;opacity:0;pointer-events:none;';
    document.body.appendChild(ifr);

    var cleaned = false;
    function cleanup() {
      if (cleaned) return;
      cleaned = true;
      setTimeout(function () {
        if (ifr.parentNode) ifr.parentNode.removeChild(ifr);
      }, 500);
      printing = false;
      el.printBtn.textContent = restore;
      syncActions();
    }

    var win;
    try {
      win = ifr.contentWindow;
      var doc = win.document;
      doc.open();
      doc.write(printHTML(list, perPage, caption));
      doc.close();
    } catch (err) {
      notice('Could not build the print document.');
      cleanup();
      return;
    }

    waitForImages(win.document, PRINT_WAIT).then(function () {
      try {
        win.focus();
        /* afterprint fires when the dialog closes in every current engine;
           the timer is the belt-and-braces path for the ones that skip it. */
        if ('onafterprint' in win) win.addEventListener('afterprint', cleanup);
        setTimeout(cleanup, 60000);
        win.print();
      } catch (err) {
        notice('The browser refused the print dialog.');
        cleanup();
      }
    }, function () {
      notice('Images did not load for printing.');
      cleanup();
    });
  }

  /* ---------------------------------------------------------------- *
   * Open / close
   * ---------------------------------------------------------------- */

  function open() {
    build();
    if (!built) return;
    isOpen = true;
    el.wrap.classList.remove('gal-hide');
    lastFocus = document.activeElement;
    render();
    /* Focus lands inside the overlay so Escape and Tab behave. */
    try { el.allBtn.focus(); } catch (err) {}
  }

  function close() {
    if (!built) return;
    closeLight();
    isOpen = false;
    el.wrap.classList.add('gal-hide');
    if (lastFocus && lastFocus.focus) { try { lastFocus.focus(); } catch (err) {} }
    lastFocus = null;
  }

  /* ---------------------------------------------------------------- *
   * Keyboard
   *
   * The host binds its own shortcuts (space = snapshot, 1-9 = effect) on
   * document. While the overlay is up those must not fire, so we listen in
   * the capture phase and stop propagation for everything we own.
   * ---------------------------------------------------------------- */

  document.addEventListener('keydown', function (ev) {
    if (!isOpen) return;

    var k = ev.key;

    if (lightOpen()) {
      if (k === 'Escape')     { closeLight(); }
      else if (k === 'ArrowLeft')  { stepLight(-1); }
      else if (k === 'ArrowRight') { stepLight(1); }
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }

    if (k === 'Escape') {
      close();
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }

    /* Swallow the host's single-key shortcuts while the gallery has focus,
       but leave Tab (focus movement) and modifier combos alone. */
    if (!ev.ctrlKey && !ev.metaKey && !ev.altKey && k !== 'Tab') {
      ev.stopPropagation();
    }
  }, true);

  /* ---------------------------------------------------------------- *
   * Boot: restore whatever a previous session left behind
   * ---------------------------------------------------------------- */

  function restore() {
    dbLoadAll().then(function (rows) {
      if (!rows || !rows.length) { notifyCount(); return; }

      rows.sort(function (a, b) {
        return (a.seq || 0) - (b.seq || 0) || (a.time || 0) - (b.time || 0);
      });

      var restored = [];
      rows.forEach(function (r) {
        if (!r || !r.blob) return;
        var s = makeShot(r.blob, r, r.id, r.seq);
        if (typeof r.seq === 'number' && r.seq > seq) seq = r.seq;
        restored.push(s);
      });

      /* Anything added while the read was in flight stays newest. */
      shots = restored.concat(shots);
      shots.forEach(function (s, i) { if (typeof s.seq !== 'number') s.seq = i; });

      enforceCap();
      notifyCount();
      if (isOpen) render();
    })['catch'](function () { notifyCount(); });
  }

  /* ---------------------------------------------------------------- *
   * Public API — exactly one global
   * ---------------------------------------------------------------- */

  window.Gallery = {
    add:   add,
    open:  open,
    close: close,
    count: function () { return shots.length; }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { build(); restore(); });
  } else {
    build();
    restore();
  }

})();
