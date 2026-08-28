'use strict';
/*
 * NIKX face fx — host application.
 * Owns capture, face detection/tracking, the render loop and the UI.
 * Visual effects live in effects/*.js and register themselves through FX.
 */

/* The FX registry and the effect packs are loaded ahead of this file, so
   FX.list is already complete by the time the app boots. */

(function () {

  /* ---------------------------------------------------------------- *
   * DOM
   * ---------------------------------------------------------------- */
  var $ = function (id) { return document.getElementById(id); };
  var app = $('app'), out = $('out'), ctx = out.getContext('2d', { alpha: false });
  var gate = $('gate'), gateMsg = $('gateMsg'), startBtn = $('startBtn');
  var fxList = $('fxList'), fxDesc = $('fxDesc'), paramsEl = $('params');
  var camSel = $('camSel'), resSel = $('resSel');
  var mirrorChk = $('mirrorChk'), boxChk = $('boxChk');
  var sensRange = $('sensRange'), sensVal = $('sensVal');
  var fpsEl = $('fps'), faceCountEl = $('faceCount'), resEl = $('res');
  var palmOn = $('palmOn'), leftSel = $('leftSel'), rightSel = $('rightSel'), palmHud = $('palmHud');
  var swipeOn = $('swipeOn'), swipeHud = $('swipeHud');
  var snapOn = $('snapOn'), snapNote = $('snapNote');
  var guide = $('guide'), guideClose = $('guideClose'), guideOpen = $('guideOpen');
  var swipeFlash = -1e9;
  var snapper = null;
  var snapBtn = $('snapBtn'), recBtn = $('recBtn'), freezeBtn = $('freezeBtn');
  var recDot = $('recDot');

  /* ---------------------------------------------------------------- *
   * State
   * ---------------------------------------------------------------- */
  var video = document.createElement('video');
  video.playsInline = true; video.muted = true; video.autoplay = true;

  var src = document.createElement('canvas');          // clean mirrored frame
  var sctx = src.getContext('2d', { alpha: false });
  var det = document.createElement('canvas');          // small buffer for detection
  var dctx = det.getContext('2d', { alpha: false, willReadFrequently: true });

  /* Detector input width. 320 rather than 240: at a normal sitting distance a
     face was only ~40 px across at 240, which is too coarse for the hand
     tracker's shape tests to mean anything. Detection cost scales with area,
     but pico is cheap enough (~2.6 ms at 240) to afford it. */
  var DET_W = 320;
  var gray = null, grayW = 0, grayH = 0;

  var classify = null;                                 // pico classifier
  var memory = null;                                   // multi-frame detection memory
  var stream = null, running = false, frozen = false;
  var current = FX.list[0];
  var paramStore = {};                                 // per-effect slider values
  var tracks = [], nextTrackId = 1;
  var frameNo = 0, t0 = performance.now();
  var fpsAcc = 0, fpsN = 0, lastT = performance.now();
  var detCost = 0, detEveryN = 1;                      // adaptive detection cadence
  var qthresh = 42;

  var palmTracker = Palm.create();
  var palmState = null;                                // last Palm.update() result

  var RES = [
    { label: '640 x 480', w: 640, h: 480 },
    { label: '1280 x 720', w: 1280, h: 720 },
    { label: '1920 x 1080', w: 1920, h: 1080 }
  ];

  /* ---------------------------------------------------------------- *
   * Helpers handed to effects
   * ---------------------------------------------------------------- */
  function rnd(n) {
    n = n | 0;
    n = (n ^ 61) ^ (n >>> 16);
    n = n + (n << 3);
    n = n ^ (n >>> 4);
    n = Math.imul(n, 0x27d4eb2d);
    n = n ^ (n >>> 15);
    return (n >>> 0) / 4294967296;
  }
  function noise(n) { return rnd(n) * 2 - 1; }

  var pool = [];
  function scratch(i, w, h) {
    w = Math.max(1, Math.ceil(w)); h = Math.max(1, Math.ceil(h));
    var c = pool[i];
    if (!c) { c = pool[i] = document.createElement('canvas'); c.ctx = c.getContext('2d'); }
    if (c.width < w || c.height < h || c.width > w * 2 + 64 || c.height > h * 2 + 64) {
      c.width = w; c.height = h;                       // resizing also clears
    } else {
      c.ctx.setTransform(1, 0, 0, 1, 0, 0);
      c.ctx.globalCompositeOperation = 'source-over';
      c.ctx.globalAlpha = 1;
      c.ctx.clearRect(0, 0, c.width, c.height);
    }
    return c;
  }

  function clampRect(x, y, w, h) {
    var x0 = Math.max(0, Math.floor(x)), y0 = Math.max(0, Math.floor(y));
    var x1 = Math.min(out.width, Math.ceil(x + w)), y1 = Math.min(out.height, Math.ceil(y + h));
    if (x1 <= x0 || y1 <= y0) return null;
    return [x0, y0, x1 - x0, y1 - y0];
  }

  /* Chromatic aberration: rebuild a region from isolated R/G/B planes,
     each drawn additively at its own horizontal offset. */
  var CH = ['#f00', '#0f0', '#00f'];
  function rgbSplit(g, source, x, y, w, h, d) {
    var r = clampRect(x, y, w, h); if (!r) return;
    x = r[0]; y = r[1]; w = r[2]; h = r[3];
    var s = scratch(5, w, h), sc = s.ctx;
    g.save();
    g.beginPath(); g.rect(x, y, w, h); g.clip();
    g.fillStyle = '#000'; g.fillRect(x, y, w, h);
    g.globalCompositeOperation = 'lighter';
    for (var i = 0; i < 3; i++) {
      sc.setTransform(1, 0, 0, 1, 0, 0);
      sc.globalCompositeOperation = 'source-over';
      sc.clearRect(0, 0, s.width, s.height);
      sc.drawImage(source, x, y, w, h, 0, 0, w, h);
      sc.globalCompositeOperation = 'multiply';
      sc.fillStyle = CH[i]; sc.fillRect(0, 0, w, h);
      sc.globalCompositeOperation = 'source-over';
      var off = (i === 0) ? -d : (i === 2 ? d : 0);
      g.drawImage(s, 0, 0, w, h, x + off, y, w, h);
    }
    g.restore();
  }

  var frameCtx = {
    src: src, W: 0, H: 0, faces: [], t: 0, frame: 0,
    p: { a: 0.5, b: 0.5, c: 0.5 },
    rnd: rnd, noise: noise, scratch: scratch, rgbSplit: rgbSplit, clampRect: clampRect
  };

  /* ---------------------------------------------------------------- *
   * Detection
   * ---------------------------------------------------------------- */
  function loadCascade() {
    return fetch('vendor/facefinder')
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.arrayBuffer();
      })
      .then(function (buf) {
        classify = pico.unpackCascade(new Uint8Array(buf));
        memory = pico.detectionMemory(5);
      });
  }

  function sizeDetBuffer() {
    var w = DET_W, h = Math.round(DET_W * out.height / out.width);
    if (!h) return;
    if (det.width !== w || det.height !== h) {
      det.width = w; det.height = h;
      gray = new Uint8Array(w * h); grayW = w; grayH = h;
    }
  }

  function detectFaces() {
    if (!classify || !out.width) return [];
    sizeDetBuffer();
    dctx.drawImage(src, 0, 0, grayW, grayH);
    var d = dctx.getImageData(0, 0, grayW, grayH).data;
    for (var i = 0, j = 0; i < gray.length; i++, j += 4) {
      // Luma; the detector only ever compares intensities so precision is moot.
      gray[i] = (d[j] * 77 + d[j + 1] * 151 + d[j + 2] * 28) >> 8;
    }
    var minDim = Math.min(grayW, grayH);
    var raw = pico.runCascade(
      { pixels: gray, nrows: grayH, ncols: grayW, ldim: grayW },
      classify,
      { shiftfactor: 0.1, minsize: Math.max(28, (minDim * 0.14) | 0), maxsize: minDim, scalefactor: 1.1 }
    );
    // Cluster across the last 5 frames: summed scores let steady faces clear the
    // threshold while single-frame false positives never do.
    var clusters = pico.clusterDetections(memory(raw), 0.2);
    var scale = out.width / grayW;
    var res = [];
    for (var k = 0; k < clusters.length; k++) {
      if (clusters[k][3] > qthresh) {
        res.push({ cx: clusters[k][1] * scale, cy: clusters[k][0] * scale, s: clusters[k][2] * scale });
      }
    }

    // Reuse the same RGBA readback for hand tracking — the face boxes tell it
    // which skin to ignore. Uses last frame's smoothed faces, which is steadier
    // than the raw clusters and costs nothing.
    if (palmOn.checked || swipeOn.checked) {
      var pf = [], inv = grayW / out.width;
      for (var q = 0; q < frameCtx.faces.length; q++) {
        var ff = frameCtx.faces[q];
        pf.push({ x: ff.x * inv, y: ff.y * inv, s: ff.s * inv });
      }
      palmState = palmTracker.update(d, grayW, grayH, pf, mirrorChk.checked);
    } else {
      palmState = null;
    }

    return res;
  }

  /* Hands drive whichever sliders they are assigned to, and the panel sliders
     follow so the mapping is visible. */
  function applyPalm() {
    if (!palmState || !current || !palmOn.checked) return;
    // A swipe is a gesture, not a parameter edit — don't let the travel yank
    // sliders around while the swipe is being recognised and consumed.
    if (palmState.cooling) return;
    var store = paramStore[current.id];
    var rows = paramsEl.children;
    var pairs = [[palmState.left, leftSel.value], [palmState.right, rightSel.value]];
    for (var i = 0; i < 2; i++) {
      var hand = pairs[i][0], key = pairs[i][1];
      // `live` (not `found`) plus a confirmation streak: parameters hold
      // perfectly still unless a hand is actually there, and a brief skin
      // blob can't twitch a slider. The streak length scales with sensitivity.
      if (key === 'none' || !hand.live || hand.streak < palmState.streakNeeded) continue;
      store[key] = hand.value;
      frameCtx.p[key] = hand.value;
      var row = rows['abc'.indexOf(key)];
      if (row) {
        row.children[1].value = hand.value;
        row.children[2].textContent = hand.value.toFixed(2);
      }
    }
  }

  /* Nearest-neighbour association + exponential smoothing. A track must be seen
     twice before it is exposed to effects, which kills single-frame flicker. */
  function updateTracks(dets) {
    var i, j;
    for (i = 0; i < tracks.length; i++) tracks[i].miss++;

    for (i = 0; i < dets.length; i++) {
      var d = dets[i], best = null, bestDist = Infinity;
      for (j = 0; j < tracks.length; j++) {
        var tr = tracks[j];
        if (tr.claimed) continue;
        var dist = Math.hypot(tr.cx - d.cx, tr.cy - d.cy);
        if (dist < bestDist && dist < d.s * 0.6) { bestDist = dist; best = tr; }
      }
      if (best) {
        best.cx += (d.cx - best.cx) * 0.35;
        best.cy += (d.cy - best.cy) * 0.35;
        best.s += (d.s - best.s) * 0.22;
        best.miss = 0; best.hits++; best.claimed = true;
      } else {
        tracks.push({
          id: nextTrackId, seed: (nextTrackId * 2654435761) | 0,
          cx: d.cx, cy: d.cy, s: d.s, miss: 0, hits: 1, claimed: true
        });
        nextTrackId++;
      }
    }
    for (i = 0; i < tracks.length; i++) tracks[i].claimed = false;
    tracks = tracks.filter(function (tr) { return tr.miss < 10; });

    var live = [];
    for (i = 0; i < tracks.length; i++) {
      var tk = tracks[i];
      if (tk.hits < 2 || tk.miss > 6) continue;
      live.push({
        x: tk.cx - tk.s / 2, y: tk.cy - tk.s / 2, w: tk.s, h: tk.s,
        cx: tk.cx, cy: tk.cy, s: tk.s, seed: tk.seed, age: tk.hits
      });
    }
    live.sort(function (a, b) { return b.s - a.s; });
    return live;
  }

  /* ---------------------------------------------------------------- *
   * Render loop
   * ---------------------------------------------------------------- */
  function tick() {
    if (!running) return;
    requestAnimationFrame(tick);

    var now = performance.now();
    var dt = now - lastT; lastT = now;
    fpsAcc += dt; fpsN++;
    if (fpsN >= 20) {
      fpsEl.textContent = Math.round(1000 / (fpsAcc / fpsN)) + ' fps';
      fpsAcc = 0; fpsN = 0;
    }

    if (!frozen && video.readyState >= 2) {
      sctx.setTransform(1, 0, 0, 1, 0, 0);
      if (mirrorChk.checked) sctx.setTransform(-1, 0, 0, 1, src.width, 0);
      sctx.drawImage(video, 0, 0, src.width, src.height);
      sctx.setTransform(1, 0, 0, 1, 0, 0);
    }

    if (frameNo % detEveryN === 0) {
      var d0 = performance.now();
      frameCtx.faces = updateTracks(detectFaces());
      detCost = detCost * 0.8 + (performance.now() - d0) * 0.2;
      // Back off to every other frame if detection is eating the budget.
      detEveryN = detCost > 14 ? 2 : 1;
    }
    faceCountEl.textContent = frameCtx.faces.length + (frameCtx.faces.length === 1 ? ' face' : ' faces');

    if (swipeOn.checked && palmState && palmState.swipe) {
      cycleFx(palmState.swipe);
      swipeFlash = now;
    }

    applyPalm();

    // Brief on-screen confirmation that a swipe registered.
    if (now - swipeFlash < 700) {
      swipeHud.classList.remove('hidden');
    } else {
      swipeHud.classList.add('hidden');
    }

    if (palmOn.checked && palmState) {
      palmHud.classList.remove('hidden');
      palmHud.textContent =
        'L ' + (palmState.left.found ? palmState.left.value.toFixed(2) : '--') +
        '   R ' + (palmState.right.found ? palmState.right.value.toFixed(2) : '--');
    } else {
      palmHud.classList.add('hidden');
    }

    frameCtx.W = out.width; frameCtx.H = out.height;
    frameCtx.t = (now - t0) / 1000;
    frameCtx.frame = frameNo;

    // Host paints the clean frame first; effects layer on or repaint.
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
    ctx.filter = 'none'; ctx.imageSmoothingEnabled = true;
    ctx.drawImage(src, 0, 0);

    if (current) {
      try {
        current.draw(ctx, frameCtx);
      } catch (err) {
        // Drop to the clean frame rather than swapping to another effect,
        // which could throw again and cycle. The user picks the next one.
        console.error('effect "' + current.id + '" threw, disabling it:', err);
        current = null;
        syncFxUI();
        buildParamsUI();
      }
      // Defend the next frame against state an effect forgot to restore.
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
      ctx.filter = 'none'; ctx.imageSmoothingEnabled = true;
    }

    if (boxChk.checked) {
      ctx.strokeStyle = '#e8482f'; ctx.lineWidth = Math.max(1, out.width / 640);
      ctx.font = (11 * out.width / 640) + 'px ui-monospace, monospace';
      ctx.fillStyle = '#e8482f';
      for (var i = 0; i < frameCtx.faces.length; i++) {
        var fa = frameCtx.faces[i];
        ctx.strokeRect(fa.x, fa.y, fa.w, fa.h);
        ctx.fillText('#' + i + '  ' + Math.round(fa.s) + 'px', fa.x, fa.y - 4);
      }

      if (palmState) {
        var k = out.width / grayW;                 // detector space -> canvas
        [['L', palmState.left, '#38b6a0'], ['R', palmState.right, '#e8b33f']]
          .forEach(function (h) {
            var st = h[1];
            if (!st.found) return;
            ctx.strokeStyle = h[2]; ctx.fillStyle = h[2];
            ctx.strokeRect(st.x * k, st.y * k, st.w * k, st.h * k);
            ctx.fillText(h[0] + '  ' + st.value.toFixed(2), st.x * k, st.y * k - 4);
          });
      }
    }

    frameNo++;
  }

  /* ---------------------------------------------------------------- *
   * Camera
   * ---------------------------------------------------------------- */
  function pickRes() { return RES[resSel.selectedIndex] || RES[1]; }

  function startCamera() {
    var r = pickRes();
    var constraints = {
      audio: false,
      video: {
        width: { ideal: r.w }, height: { ideal: r.h }, frameRate: { ideal: 30 },
        facingMode: 'user'
      }
    };
    if (camSel.value) {
      delete constraints.video.facingMode;
      constraints.video.deviceId = { exact: camSel.value };
    }

    if (stream) stream.getTracks().forEach(function (t) { t.stop(); });

    return navigator.mediaDevices.getUserMedia(constraints)
      .then(function (s) {
        stream = s; video.srcObject = s;
        return video.play();
      })
      .then(function () {
        return new Promise(function (res) {
          if (video.videoWidth) return res();
          video.onloadedmetadata = function () { res(); };
        });
      })
      .then(function () {
        out.width = src.width = video.videoWidth;
        out.height = src.height = video.videoHeight;
        resEl.textContent = out.width + ' x ' + out.height;
        sizeDetBuffer();
        tracks = [];
        gate.classList.add('hidden');
        showGuide(true);          // greet each visitor with the gesture guide
        if (!running) { running = true; lastT = performance.now(); requestAnimationFrame(tick); }
        return listCameras();
      });
  }

  function listCameras() {
    if (!navigator.mediaDevices.enumerateDevices) return;
    return navigator.mediaDevices.enumerateDevices().then(function (devs) {
      var cams = devs.filter(function (d) { return d.kind === 'videoinput'; });
      var keep = camSel.value;
      camSel.innerHTML = '';
      cams.forEach(function (c, i) {
        var o = document.createElement('option');
        o.value = c.deviceId; o.textContent = c.label || ('Camera ' + (i + 1));
        camSel.appendChild(o);
      });
      if (keep) camSel.value = keep;
      else if (stream) {
        var tr = stream.getVideoTracks()[0];
        var id = tr && tr.getSettings && tr.getSettings().deviceId;
        if (id) camSel.value = id;
      }
    });
  }

  /* ---------------------------------------------------------------- *
   * UI
   * ---------------------------------------------------------------- */
  function buildFxUI() {
    fxList.innerHTML = '';
    FX.list.forEach(function (e) {
      paramStore[e.id] = paramStore[e.id] || { a: 0.5, b: 0.5, c: 0.5 };
      var b = document.createElement('button');
      b.className = 'fxBtn'; b.dataset.id = e.id;
      var n = document.createElement('b'); n.textContent = e.name || e.id.toUpperCase();
      var d = document.createElement('i'); d.textContent = e.desc || '';
      b.appendChild(n); b.appendChild(d);
      b.addEventListener('click', function () { selectFx(e.id); });
      fxList.appendChild(b);
    });
  }

  function buildParamsUI() {
    paramsEl.innerHTML = '';
    if (!current) return;
    var store = paramStore[current.id];
    ['a', 'b', 'c'].forEach(function (key, i) {
      var label = document.createElement('label'); label.className = 'ctl';
      var name = document.createElement('span'); name.className = 'ctlName';
      name.textContent = current.params[i];
      var rng = document.createElement('input');
      rng.type = 'range'; rng.min = 0; rng.max = 1; rng.step = 0.01; rng.value = store[key];
      var val = document.createElement('span'); val.className = 'ctlVal';
      val.textContent = Number(store[key]).toFixed(2);
      rng.addEventListener('input', function () {
        store[key] = parseFloat(rng.value);
        frameCtx.p[key] = store[key];
        val.textContent = store[key].toFixed(2);
      });
      label.appendChild(name); label.appendChild(rng); label.appendChild(val);
      paramsEl.appendChild(label);
    });
    frameCtx.p.a = store.a; frameCtx.p.b = store.b; frameCtx.p.c = store.c;
    fillHandSel(leftSel); fillHandSel(rightSel);
  }

  /* The hand-assignment dropdowns name the *current* effect's parameters,
     so relabel them whenever the effect changes. */
  function fillHandSel(sel) {
    var keep = sel.value || sel.getAttribute('data-def') || 'none';
    sel.innerHTML = '';
    var none = document.createElement('option');
    none.value = 'none'; none.textContent = 'none';
    sel.appendChild(none);
    ['a', 'b', 'c'].forEach(function (k, i) {
      var o = document.createElement('option');
      o.value = k; o.textContent = current.params[i];
      sel.appendChild(o);
    });
    sel.value = keep;
  }

  function syncFxUI() {
    Array.prototype.forEach.call(fxList.children, function (b) {
      b.classList.toggle('on', current && b.dataset.id === current.id);
    });
    fxDesc.textContent = current ? (current.desc || '') : '';
  }

  /* Step through the effect list, wrapping at both ends. dir is +1 / -1. */
  function cycleFx(dir) {
    var i = FX.list.indexOf(current);
    if (i < 0) i = 0;
    var n = FX.list.length;
    selectFx(FX.list[((i + dir) % n + n) % n].id);
  }

  function selectFx(id) {
    var e = FX.list.filter(function (x) { return x.id === id; })[0];
    if (!e) return;
    current = e;
    syncFxUI();
    buildParamsUI();
  }

  /* ---------------------------------------------------------------- *
   * Capture actions
   * ---------------------------------------------------------------- */
  function stamp() { return (current ? current.id : 'frame') + '-' + Date.now(); }

  function saveBlob(blob, name) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 10000);
  }

  /* Snapshots go to the gallery for review and printing rather than straight
     to disk; without the gallery module we fall back to a direct download. */
  function snapshot() {
    if (!out.width) return;
    out.toBlob(function (blob) {
      if (window.Gallery && Gallery.add) {
        Gallery.add(blob, {
          effect: current ? current.id : 'raw',
          w: out.width, h: out.height, time: Date.now()
        });
        flashShutter();
      } else {
        saveBlob(blob, 'nikx-' + stamp() + '.png');
      }
    }, 'image/png');
  }

  /* Brief white flash so a capture is unmistakable in a booth. */
  var shutterAt = 0;
  function flashShutter() {
    shutterAt = performance.now();
    var el = document.getElementById('shutter');
    if (!el) return;
    el.classList.remove('hidden');
    setTimeout(function () { el.classList.add('hidden'); }, 120);
  }

  var recorder = null, chunks = [], recStart = 0, recTimer = null;
  function toggleRecord() {
    if (recorder && recorder.state === 'recording') { recorder.stop(); return; }
    if (!running || !out.captureStream || typeof MediaRecorder === 'undefined') return;
    var s = out.captureStream(30);
    var mime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
      .filter(function (m) { return MediaRecorder.isTypeSupported(m); })[0];
    chunks = [];
    recorder = new MediaRecorder(s, mime ? { mimeType: mime, videoBitsPerSecond: 8e6 } : undefined);
    recorder.ondataavailable = function (ev) { if (ev.data.size) chunks.push(ev.data); };
    recorder.onstop = function () {
      clearInterval(recTimer);
      recBtn.classList.remove('on'); recBtn.textContent = 'RECORD';
      recDot.classList.add('hidden');
      var blob = new Blob(chunks, { type: 'video/webm' });
      // Hand the clip to the delivery module so the visitor can have a link
      // sent to them; with no module loaded, just save it locally.
      if (window.Delivery && Delivery.offer) {
        Delivery.offer(blob, {
          effect: current ? current.id : 'raw',
          durationMs: Date.now() - recStart,
          w: out.width, h: out.height, time: Date.now()
        });
      } else {
        saveBlob(blob, 'nikx-' + stamp() + '.webm');
      }
    };
    recorder.start(250);
    recStart = Date.now();
    recBtn.classList.add('on'); recBtn.textContent = 'STOP';
    recDot.classList.remove('hidden');
    recTimer = setInterval(function () {
      var el = Math.floor((Date.now() - recStart) / 1000);
      var mm = String(Math.floor(el / 60)); while (mm.length < 2) mm = '0' + mm;
      var ss = String(el % 60); while (ss.length < 2) ss = '0' + ss;
      recDot.textContent = 'REC ' + mm + ':' + ss;
    }, 250);
  }

  function toggleFreeze() {
    frozen = !frozen;
    freezeBtn.classList.toggle('on', frozen);
    freezeBtn.textContent = frozen ? 'RESUME' : 'FREEZE';
  }

  /* ---------------------------------------------------------------- *
   * Wiring
   * ---------------------------------------------------------------- */
  RES.forEach(function (r) {
    var o = document.createElement('option'); o.textContent = r.label; resSel.appendChild(o);
  });
  resSel.selectedIndex = RES.length - 1;   // default to the highest resolution

  /* Hand-tracker sensitivity: low = needs a big, solid, compact, face-sized
     hand (few false positives); high = permissive. Tunable live so it can be
     matched to the actual room rather than guessed at. */
  var palmSens = $('palmSens'), palmSensVal = $('palmSensVal');
  palmSens.min = 0; palmSens.max = 1; palmSens.step = 0.01;
  palmSens.value = palmTracker.getSensitivity();
  palmSensVal.textContent = Number(palmSens.value).toFixed(2);
  palmSens.addEventListener('input', function () {
    palmTracker.setSensitivity(parseFloat(palmSens.value));
    palmSensVal.textContent = Number(palmSens.value).toFixed(2);
  });

  sensRange.min = 15; sensRange.max = 90; sensRange.step = 1; sensRange.value = qthresh;
  sensVal.textContent = qthresh;
  sensRange.addEventListener('input', function () {
    qthresh = parseFloat(sensRange.value); sensVal.textContent = sensRange.value;
  });

  startBtn.addEventListener('click', function () {
    startBtn.disabled = true; gateMsg.textContent = 'Requesting camera...';
    startCamera().catch(function (err) {
      startBtn.disabled = false;
      gateMsg.textContent = 'Camera failed: ' + (err && err.message ? err.message : err);
    });
  });
  /* Re-requesting the camera can fail (device busy, resolution unsupported).
     Without a catch that failed silently and the UI kept showing the old
     resolution, which is exactly how it looked during live testing. */
  function restartCamera() {
    if (!stream) return;
    startCamera().catch(function (err) {
      resEl.textContent = 'camera error';
      gateMsg.textContent = 'Could not switch camera/resolution: ' +
        (err && err.message ? err.message : err);
      gate.classList.remove('hidden');
      startBtn.disabled = false;
    });
  }
  camSel.addEventListener('change', restartCamera);
  resSel.addEventListener('change', restartCamera);
  snapBtn.addEventListener('click', snapshot);
  recBtn.addEventListener('click', toggleRecord);
  freezeBtn.addEventListener('click', toggleFreeze);

  /* ---- gesture guide ---- */
  function showGuide(on) {
    guide.classList.toggle('hidden', !on);
    guideOpen.classList.toggle('hidden', on);
  }
  guideClose.addEventListener('click', function () { showGuide(false); });
  guideOpen.addEventListener('click', function () { showGuide(true); });
  showGuide(false);   // stays hidden until the camera is live

  /* ---- snap to capture (microphone) ---- */
  snapOn.addEventListener('change', function () {
    if (snapOn.checked) {
      if (!snapper) snapper = Snap.create(function () { snapshot(); });
      snapNote.className = '';
      snapNote.textContent = 'Requesting microphone...';
      snapper.start().then(function () {
        snapNote.className = '';
        snapNote.textContent = 'Listening. Audio is analysed live and never recorded or sent.';
      }).catch(function (err) {
        snapOn.checked = false;
        snapNote.className = 'err';
        snapNote.textContent = 'Microphone unavailable: ' +
          (err && err.message ? err.message : err);
      });
    } else {
      if (snapper) snapper.stop();
      snapNote.className = '';
      snapNote.textContent = '';
    }
  });

  /* Rebuild the hand tracker's model of the room. Worth doing whenever the
     scene changes, or if it starts seeing hands that aren't there. */
  var recalBtn = $('recalBtn'), recalNote = $('recalNote');
  recalBtn.addEventListener('click', function () {
    palmTracker.recalibrate();
    recalNote.textContent = 'Learning the room — stand clear, hands down, ~3s.';
    setTimeout(function () { recalNote.textContent = 'Ready.'; }, 3000);
    setTimeout(function () { recalNote.textContent = ''; }, 6000);
  });

  var galBtn = $('galBtn'), queueBtn = $('queueBtn');
  galBtn.addEventListener('click', function () {
    if (window.Gallery && Gallery.open) Gallery.open();
  });
  queueBtn.addEventListener('click', function () {
    if (window.Delivery && Delivery.open) Delivery.open();
  });

  // The modules report their counts back so the buttons can show them.
  if (window.Gallery) {
    Gallery.onChange = function (n) { galBtn.textContent = n ? 'GALLERY ' + n : 'GALLERY'; };
    if (Gallery.count) Gallery.onChange(Gallery.count());
  }
  if (window.Delivery) {
    Delivery.onChange = function (n) { queueBtn.textContent = n ? 'SENDS ' + n : 'SENDS'; };
    if (Delivery.pending) Delivery.onChange(Delivery.pending());
  }

  window.addEventListener('keydown', function (ev) {
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(ev.target.tagName)) return;
    var k = ev.key.toLowerCase();
    if (k >= '1' && k <= '9') {
      var e = FX.list[parseInt(k, 10) - 1];
      if (e) { selectFx(e.id); ev.preventDefault(); }
    } else if (k === ' ') { snapshot(); ev.preventDefault(); }
    else if (k === 'f') toggleFreeze();
    else if (k === 'r') toggleRecord();
    else if (k === 'h') app.classList.toggle('panelHidden');
    else if (k === 'g' && window.Gallery && Gallery.open) Gallery.open();
  });

  /* ---------------------------------------------------------------- *
   * Boot
   * ---------------------------------------------------------------- */
  /* Diagnostics hook — lets the tracker be inspected and tuned against a real
     room from the console. Read-only view of live state; no behaviour depends
     on it. */
  window.__nikx = {
    get palm() { return palmState; },
    get faces() { return frameCtx.faces; },
    tracker: palmTracker,
    detW: function () { return grayW; },
    scale: function () { return out.width / grayW; }
  };

  buildFxUI();
  if (FX.list.length) selectFx(FX.list[0].id);

  if (location.protocol === 'file:') {
    gateMsg.innerHTML = 'This page must be served over http — browsers block both the ' +
      'camera and local file loading on <code>file://</code>.<br>Run <b>serve.cmd</b> in this folder.';
    startBtn.disabled = true;
  } else if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    gateMsg.textContent = 'This browser does not expose a camera API.';
    startBtn.disabled = true;
  } else {
    gateMsg.textContent = 'Loading detector...';
    startBtn.disabled = true;
    loadCascade().then(function () {
      gateMsg.textContent = 'Detector ready — ' + FX.list.length + ' effects loaded.';
      startBtn.disabled = false;
    }).catch(function (err) {
      gateMsg.textContent = 'Could not load vendor/facefinder (' + err.message + ').';
    });
  }
})();
