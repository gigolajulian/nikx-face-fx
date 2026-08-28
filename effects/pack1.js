'use strict';
/* NIKX effect pack 1 — censor / mosaic / slice / shatter
   Canvas2D only. Registers against the global FX provided by the host. */
(function () {

  var TAU = Math.PI * 2;
  var MAX_FACES = 3;          // hard cap on how many faces we process per frame
  /* Pre-multiplied tone overlay: baking the 0.55 into the colour string means
     the tile loop never has to touch globalAlpha, which was costing two canvas
     state changes per tile (~3200 per face at a 40x40 grid). */
  var GREY5A = ['rgba(0,0,0,0.55)', 'rgba(64,64,64,0.55)', 'rgba(128,128,128,0.55)',
                'rgba(192,192,192,0.55)', 'rgba(255,255,255,0.55)'];

  var GREY5 = ['rgb(0,0,0)', 'rgb(64,64,64)', 'rgb(128,128,128)',
               'rgb(191,191,191)', 'rgb(255,255,255)'];

  // f.rnd/f.noise want an integer key; keep keys in unsigned 32-bit range.
  function K(n) { return n >>> 0; }

  // ---------------------------------------------------------------- CENSOR --

  function censorFace(ctx, f, face, a, b, c) {
    var s = face.s;
    var seed = face.seed | 0;

    // Core redaction area: the detector box expanded ~15%.
    var coreS = s * 1.15;
    var coreX = face.cx - coreS * 0.5;
    var coreY = face.cy - coreS * 0.5;
    var coreR = coreX + coreS;
    var coreB = coreY + coreS;

    // Slider b pushes a ragged ring of blocks past that core.
    var spread = b * s * 0.5;

    var r = f.clampRect(coreX - spread, coreY - spread,
                        coreS + spread * 2, coreS + spread * 2);
    if (!r) return;

    // Snap to whole pixels so the block grid never lands on half-pixels.
    var rx = Math.floor(r[0]), ry = Math.floor(r[1]);
    var rw = Math.ceil(r[0] + r[2]) - rx, rh = Math.ceil(r[1] + r[3]) - ry;
    if (rx + rw > f.W) rw = f.W - rx;
    if (ry + rh > f.H) rh = f.H - ry;
    if (rw < 4 || rh < 4) return;

    var block = 6 + a * 54;                       // ~6..60 px per block
    var cols = Math.max(1, Math.round(rw / block));
    var rows = Math.max(1, Math.round(rh / block));
    var bw = rw / cols, bh = rh / rows;

    // Downsample the whole region once — the browser averages for us.
    var sc = f.scratch(0, cols, rows);
    var sctx = sc.ctx;
    sctx.save();
    sctx.imageSmoothingEnabled = true;
    sctx.drawImage(f.src, rx, ry, rw, rh, 0, 0, cols, rows);
    sctx.restore();

    // Posterize on the tiny canvas: one getImageData over a few thousand px.
    var levels = Math.round(32 - c * 28);
    if (levels < 2) levels = 2;
    if (levels < 32) {
      var img = sctx.getImageData(0, 0, cols, rows);
      var d = img.data, step = 255 / (levels - 1), inv = 1 / step, i;
      for (i = 0; i < d.length; i += 4) {
        d[i]     = Math.round(d[i]     * inv) * step;
        d[i + 1] = Math.round(d[i + 1] * inv) * step;
        d[i + 2] = Math.round(d[i + 2] * inv) * step;
      }
      sctx.putImageData(img, 0, 0);
    }

    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(sc, 0, 0, cols, rows, rx, ry, rw, rh);

    // Second pass: fray the outer ring, and punch a few pure-black bars.
    var blackP = c * 0.10;
    var gx, gy, idx, bx, by, px, py, pw, ph, ox, oy, out, keep;
    for (gy = 0; gy < rows; gy++) {
      by = ry + gy * bh;
      py = Math.round(by); ph = Math.round(by + bh) - py;
      oy = 0;
      var bcy = by + bh * 0.5;
      if (bcy < coreY) oy = coreY - bcy; else if (bcy > coreB) oy = bcy - coreB;
      for (gx = 0; gx < cols; gx++) {
        bx = rx + gx * bw;
        idx = gy * cols + gx;
        var bcx = bx + bw * 0.5;
        ox = 0;
        if (bcx < coreX) ox = coreX - bcx; else if (bcx > coreR) ox = bcx - coreR;
        out = ox > oy ? ox : oy;

        px = Math.round(bx); pw = Math.round(bx + bw) - px;

        if (out > 0) {
          // Outside the core: probability of survival falls off fast, so the
          // silhouette frays instead of ending on a clean rectangle.
          keep = spread > 0 ? 1 - out / spread : 0;
          keep = keep > 0 ? keep * keep : 0;
          if (f.rnd(K(seed * 7919 + idx * 3 + 1)) > keep) {
            // dropped: restore the sharp frame here
            ctx.drawImage(f.src, px, py, pw, ph, px, py, pw, ph);
            continue;
          }
        }
        if (blackP > 0 && f.rnd(K(seed * 104729 + idx * 13 + 7)) < blackP) {
          ctx.fillStyle = '#000';
          ctx.fillRect(px, py, pw, ph);
        }
      }
    }
    ctx.restore();
  }

  FX.register({
    id: 'censor',
    name: 'CENSOR',
    desc: 'Blocky pixel redaction over the face',
    params: ['Block', 'Spread', 'Hard'],
    draw: function (ctx, f) {
      var faces = f.faces;
      if (!faces || !faces.length) return;
      var n = faces.length < MAX_FACES ? faces.length : MAX_FACES;
      for (var i = 0; i < n; i++) censorFace(ctx, f, faces[i], f.p.a, f.p.b, f.p.c);
    }
  });

  // ---------------------------------------------------------------- MOSAIC --

  function mosaicFace(ctx, f, face, a, b, c, nf) {
    var s = face.s * 1.12;
    var rx = face.cx - s * 0.5, ry = face.cy - s * 0.5;
    var W = Math.max(4, Math.ceil(s));
    var cl = f.clampRect(rx, ry, s, s);
    if (!cl) return;

    var N = Math.max(4, Math.round(8 + a * 26));   // ~8..34 tiles per side
    // Tile cost is N^2 per face, so a fine grid on several faces overruns the
    // frame budget. Spread a fixed tile budget across the tracked faces.
    if (nf > 1) N = Math.max(6, Math.round(N / Math.sqrt(nf)));

    // Desaturate once into a region-local scratch. Off-canvas parts of the
    // square stay transparent, so those tiles simply aren't drawn.
    var g = f.scratch(1, W, W);
    var gctx = g.ctx;
    gctx.save();
    gctx.filter = 'grayscale(1) contrast(1.2)';
    gctx.drawImage(f.src, cl[0], cl[1], cl[2], cl[3],
                   cl[0] - rx, cl[1] - ry, cl[2], cl[3]);
    gctx.restore();

    // One N x N read gives us a brightness value per tile.
    var q = f.scratch(2, N, N);
    var qctx = q.ctx;
    qctx.drawImage(g, 0, 0, W, W, 0, 0, N, N);
    var data = qctx.getImageData(0, 0, N, N).data;

    var tw = s / N, th = s / N;
    var seed = face.seed | 0;
    var dropP = b * 0.45;
    var jit = c * 2.5;              // tile offset in px
    var misScale = c * 0.06;        // tile mis-scale

    ctx.save();
    var i, j, idx, pi, dx, dy, ox, oy, sc2, rr;
    for (j = 0; j < N; j++) {
      dy = ry + j * th;
      for (i = 0; i < N; i++) {
        idx = j * N + i;
        pi = idx * 4;
        if (data[pi + 3] < 8) continue;      // outside the canvas
        dx = rx + i * tw;

        // Stable per face+tile, so the pattern never strobes frame to frame.
        rr = f.rnd(K(seed * 7919 + idx));
        if (rr < dropP) {
          ctx.fillStyle = f.rnd(K(seed * 7919 + idx * 31 + 5)) < 0.35
            ? '#0a0a0a' : '#f2f0ec';
          ctx.fillRect(dx, dy, tw + 0.5, th + 0.5);
          continue;
        }

        ox = jit ? f.noise(K(seed * 3301 + idx)) * jit : 0;
        oy = jit ? f.noise(K(seed * 3301 + idx * 7 + 1)) * jit : 0;
        sc2 = misScale ? 1 + f.noise(K(seed * 911 + idx * 5 + 3)) * misScale : 1;

        ctx.drawImage(g, i * tw, j * th, tw, th,
                      dx + ox, dy + oy, tw * sc2, th * sc2);

        // Flat quantized tone over the tile's own patch -> halftone read.
        ctx.fillStyle = GREY5A[(data[pi] * 4 / 255 + 0.5) | 0];
        ctx.fillRect(dx + ox, dy + oy, tw * sc2, th * sc2);
      }
    }
    ctx.restore();
  }

  FX.register({
    id: 'mosaic',
    name: 'MOSAIC',
    desc: 'Monochrome contact-grid of quantized tiles',
    params: ['Grid', 'Drop', 'Jitter'],
    draw: function (ctx, f) {
      var faces = f.faces;
      if (!faces || !faces.length) return;
      var n = faces.length < MAX_FACES ? faces.length : MAX_FACES;
      for (var i = 0; i < n; i++) mosaicFace(ctx, f, faces[i], f.p.a, f.p.b, f.p.c, n);
    }
  });

  // ----------------------------------------------------------------- SLICE --

  function sliceFace(ctx, f, face, a, b, c) {
    var s = face.s;
    var rw = s * 1.25;
    var cl = f.clampRect(face.cx - rw * 0.5, face.cy - rw * 0.5, rw, rw);
    if (!cl) return;
    var rx = cl[0], ry = cl[1], cw = cl[2], ch = cl[3];
    if (cw < 8 || ch < 8) return;

    var count = Math.round(20 + a * 40);          // 20..60 slices
    var sh = ch / count;
    var maxShift = (0.03 + b * 0.55) * s;
    var seed = face.seed | 0;

    // Hold each displacement pattern for 3..8 frames, then reshuffle: the
    // motion reads as mechanical bursts rather than per-frame noise.
    var hold = 3 + (seed % 6);
    var burst = (f.frame / hold) | 0;

    // Full-size buffer so rgbSplit's source and dest coords line up.
    var buf = f.scratch(3, f.W, f.H);
    var bctx = buf.ctx;
    bctx.drawImage(f.src, rx, ry, cw, ch, rx, ry, cw, ch);   // base, no gaps

    var i, k, sy, dh, srcH;
    for (i = 0; i < count; i++) {
      k = K(seed * 6151 + burst * 131 + i);
      sy = ry + i * sh;
      srcH = sy + sh > ry + ch ? ry + ch - sy : sh;
      if (srcH <= 0) break;
      dh = srcH;
      // A few slices get stretched vertically to smear over their neighbours.
      if (f.rnd(K(k * 7 + 3)) < 0.14) dh = srcH * (1.5 + f.rnd(K(k * 11 + 5)) * 1.6);
      bctx.drawImage(f.src, rx, sy, cw, srcH,
                     rx + f.noise(k) * maxShift, sy, cw, dh);
    }

    f.rgbSplit(ctx, buf, rx, ry, cw, ch, 1 + c * 9);

    // Signature: thin saturated red bars on random slice boundaries.
    var bars = 2 + ((f.rnd(K(seed * 313 + burst)) * 4) | 0);   // 2..5
    ctx.save();
    ctx.fillStyle = '#e01b1b';
    for (i = 0; i < bars; i++) {
      k = K(seed * 977 + burst * 17 + i);
      ctx.globalAlpha = 0.45 + f.rnd(K(k * 5 + 2)) * 0.4;
      ctx.fillRect(rx - s * 0.06 + f.noise(K(k * 7 + 3)) * s * 0.08,
                   ry + ((f.rnd(k) * count) | 0) * sh,
                   cw + s * 0.12,
                   1.5 + f.rnd(K(k * 3 + 1)) * 5);
    }
    ctx.restore();
  }

  FX.register({
    id: 'slice',
    name: 'SLICE',
    desc: 'Torn horizontal datamosh with red marker bars',
    params: ['Slices', 'Shift', 'RGB'],
    draw: function (ctx, f) {
      var faces = f.faces;
      if (!faces || !faces.length) return;
      var n = faces.length < MAX_FACES ? faces.length : MAX_FACES;
      for (var i = 0; i < n; i++) sliceFace(ctx, f, faces[i], f.p.a, f.p.b, f.p.c);
    }
  });

  // --------------------------------------------------------------- SHATTER --

  function shatterFace(ctx, f, face, a, b, c) {
    var s = face.s;
    var rw = s * 1.2;
    var cl = f.clampRect(face.cx - rw * 0.5, face.cy - rw * 0.5, rw, rw);
    if (!cl) return;
    var rx = cl[0], ry = cl[1], cw = cl[2], ch = cl[3];
    if (cw < 12 || ch < 12) return;

    var count = Math.round(10 + a * 14);           // 10..24 fragments
    var seed = face.seed | 0;
    // Fragment shapes persist ~10 frames; the per-face offset de-syncs faces.
    var gen = ((f.frame + (seed & 7)) / 10) | 0;
    var maxOff = (0.02 + b * 0.26) * s;
    var maxRot = c * 0.15;                         // +/- 0.15 rad max

    ctx.save();
    var i, t, k, fw, fh, fx, fy, ang, dist, ovx, ovy, rot, tails, u;
    for (i = 0; i < count; i++) {
      k = K(seed * 40503 + gen * 251 + i * 17);
      fw = cw * (0.16 + f.rnd(k) * 0.42);
      fh = ch * (0.08 + f.rnd(K(k + 1)) * 0.28);
      fx = rx + f.rnd(K(k + 2)) * (cw - fw);
      fy = ry + f.rnd(K(k + 3)) * (ch - fh);
      ang = f.rnd(K(k + 4)) * TAU;
      dist = maxOff * (0.25 + f.rnd(K(k + 5)) * 0.75);
      ovx = Math.cos(ang) * dist;
      ovy = Math.sin(ang) * dist;
      rot = f.noise(K(k + 6)) * maxRot;
      tails = 3 + ((f.rnd(K(k + 7)) * 3.99) | 0);  // 3..6 copies = drag tail

      for (t = 0; t < tails; t++) {
        u = (t + 1) / tails;                       // 0 -> origin, 1 -> full offset
        ctx.globalAlpha = 0.16 + 0.84 * u * u;     // tail fades out behind
        if (rot !== 0) {
          ctx.save();
          ctx.translate(fx + ovx * u + fw * 0.5, fy + ovy * u + fh * 0.5);
          ctx.rotate(rot * u);
          ctx.drawImage(f.src, fx, fy, fw, fh, -fw * 0.5, -fh * 0.5, fw, fh);
          ctx.restore();
        } else {
          ctx.drawImage(f.src, fx, fy, fw, fh, fx + ovx * u, fy + ovy * u, fw, fh);
        }
      }
    }
    ctx.restore();
  }

  FX.register({
    id: 'shatter',
    name: 'SHATTER',
    desc: 'Fragments dragged off the face in smear trails',
    params: ['Frags', 'Throw', 'Spin'],
    draw: function (ctx, f) {
      var faces = f.faces;
      if (!faces || !faces.length) return;
      var n = faces.length < MAX_FACES ? faces.length : MAX_FACES;
      for (var i = 0; i < n; i++) shatterFace(ctx, f, faces[i], f.p.a, f.p.b, f.p.c);
    }
  });

}());
