'use strict';
/* NIKX effect pack 2 — sheet / collage / smear / stretch
 * Canvas2D only. Registers against the global FX contract.
 * Everything that could be allocated per-frame is hoisted to module scope.
 */
(function () {

  // ---------------------------------------------------------------------------
  // shared helpers (hoisted — never allocate inside a draw loop)
  // ---------------------------------------------------------------------------

  var canFilter = -1; // lazily probed: 1 = ctx.filter supported, 0 = fall back

  function probeFilter(ctx) {
    if (canFilter === -1) canFilter = (typeof ctx.filter === 'string') ? 1 : 0;
    return canFilter === 1;
  }

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  /* Draw a source rect into a dest rect with `object-fit: cover` semantics:
   * the source sub-rect is trimmed (never squashed) so its aspect matches dest.
   * The trimmed rect is then scaled/nudged to sit inside the source canvas,
   * so crops that hang off the frame edge still draw undistorted. */
  function coverDraw(ctx, src, sx, sy, sw, sh, dx, dy, dw, dh) {
    if (sw <= 0 || sh <= 0 || dw <= 0 || dh <= 0) return;
    var SW = src.width, SH = src.height;

    // largest scale that fills the dest -> smallest visible source window
    var scale = Math.max(dw / sw, dh / sh);
    var vw = dw / scale, vh = dh / scale;
    var vx = sx + (sw - vw) * 0.5;
    var vy = sy + (sh - vh) * 0.5;

    // if the window is bigger than the frame, zoom in (keeps aspect)
    if (vw > SW) { var k = SW / vw; vx += vw * (1 - k) * 0.5; vw *= k; vh *= k; }
    if (vh > SH) { var k2 = SH / vh; vy += vh * (1 - k2) * 0.5; vh *= k2; vw *= k2; }

    vx = clamp(vx, 0, SW - vw);
    vy = clamp(vy, 0, SH - vh);
    if (vw < 1 || vh < 1) return;

    ctx.drawImage(src, vx, vy, vw, vh, dx, dy, dw, dh);
  }

  /* Desaturate an already-drawn rect when ctx.filter isn't available. */
  function desatRect(ctx, x, y, w, h) {
    ctx.globalCompositeOperation = 'saturation';
    ctx.fillStyle = '#808080';
    ctx.fillRect(x, y, w, h);
    ctx.globalCompositeOperation = 'source-over';
  }

  /* Synthesise a face-shaped box at the centre of frame for the no-face case. */
  var FALLBACK = { x: 0, y: 0, w: 0, h: 0, cx: 0, cy: 0, s: 0, seed: 7, age: 999 };
  function centreFace(f) {
    var s = Math.min(f.W, f.H) * 0.52;
    FALLBACK.s = FALLBACK.w = FALLBACK.h = s;
    FALLBACK.cx = f.W * 0.5;
    FALLBACK.cy = f.H * 0.5;
    FALLBACK.x = FALLBACK.cx - s * 0.5;
    FALLBACK.y = FALLBACK.cy - s * 0.5;
    return FALLBACK;
  }

  // ===========================================================================
  // 1. SHEET — contact sheet of face crops
  // ===========================================================================

  /* Crop recipes as fractions of the face box: x, y, w, h (may exceed 0..1). */
  var RECIPES = [
    0.00, 0.00, 1.00, 1.00,   // whole face
   -0.50, -0.45, 2.00, 2.00,  // head & shoulders (2x out)
    0.05, 0.26, 0.90, 0.28,   // eye-pair strip
    0.10, 0.27, 0.38, 0.26,   // left eye
    0.52, 0.27, 0.38, 0.26,   // right eye
    0.28, 0.60, 0.44, 0.26,   // mouth
    0.33, 0.40, 0.34, 0.30,   // nose
    0.00, -0.10, 1.00, 0.60,  // upper half + crown
    0.00, 0.45, 1.00, 0.60,   // lower half
    0.20, 0.18, 0.60, 0.60,   // tight centre
   -0.20, -0.20, 1.40, 1.40,  // loose portrait
    0.42, 0.20, 0.58, 0.75    // right-side profile slice
  ];
  var RECIPE_N = RECIPES.length / 4;
  var SHEET_GUTTER = 1.5; // half-gutter inset per cell -> 3px between cells

  FX.register({
    id: 'sheet',
    name: 'SHEET',
    desc: 'Contact-sheet grid of face crops',
    params: ['Cols', 'Zoom', 'Mono'],

    draw: function (ctx, f) {
      var p = f.p;
      var face = f.faces.length ? f.faces[0] : centreFace(f);
      var s = face.s;

      // ground
      ctx.save();
      ctx.fillStyle = '#ece9e4';
      ctx.fillRect(0, 0, f.W, f.H);

      var cols = 2 + Math.floor(p.a * 4.999);       // 2..6
      var cellW = f.W / cols;
      var rows = Math.max(1, Math.round(f.H / cellW)); // keep cells ~square
      var cellH = f.H / rows;
      var total = cols * rows;

      // slider b: 1.55 (loose) .. 0.40 (tight), applied about each crop's centre
      var zoom = 1.55 - p.b * 1.15;
      // reshuffle which recipe lands in which cell every 40 frames
      var rot = Math.floor(f.frame / 40);
      var seed = face.seed | 0;

      // Two passes so ctx.filter is set at most once per frame:
      // pass 0 = colour cells, pass 1 = mono cells.
      var useFilter = probeFilter(ctx);
      for (var pass = 0; pass < 2; pass++) {
        if (pass === 1) {
          if (p.c <= 0.001) break;
          if (useFilter) ctx.filter = 'grayscale(1) contrast(1.45) brightness(1.05)';
        }
        for (var i = 0; i < total; i++) {
          var mono = f.rnd(seed * 7919 + i * 31 + 5) < p.c;
          if ((pass === 1) !== mono) continue;

          var col = i % cols, row = (i / cols) | 0;
          // integer edges so cells tile without seams
          var x0 = Math.round(col * cellW), x1 = Math.round((col + 1) * cellW);
          var y0 = Math.round(row * cellH), y1 = Math.round((row + 1) * cellH);
          var dx = x0 + SHEET_GUTTER, dy = y0 + SHEET_GUTTER;
          var dw = (x1 - x0) - SHEET_GUTTER * 2, dh = (y1 - y0) - SHEET_GUTTER * 2;
          if (dw <= 1 || dh <= 1) continue;

          var r = ((i * 3 + rot + seed) % RECIPE_N) * 4;
          var rw = RECIPES[r + 2] * zoom, rh = RECIPES[r + 3] * zoom;
          // re-centre the scaled crop on the original recipe centre
          var rx = RECIPES[r] + (RECIPES[r + 2] - rw) * 0.5;
          var ry = RECIPES[r + 1] + (RECIPES[r + 3] - rh) * 0.5;

          coverDraw(ctx, f.src,
            face.x + rx * s, face.y + ry * s, rw * s, rh * s,
            dx, dy, dw, dh);

          if (mono && !useFilter) desatRect(ctx, dx, dy, dw, dh);
        }
      }
      if (useFilter) ctx.filter = 'none';
      ctx.restore();
    }
  });

  // ===========================================================================
  // 2. COLLAGE — face crops interleaved with flat colour blocks
  // ===========================================================================

  var PALETTE = ['#e8482f', '#c2231b', '#7d1410', '#f28b6a', '#3d0a08', '#ffffff'];
  var PAL_N = PALETTE.length;
  /* landmark targets as fractions of the face box: x, y pairs */
  var LM = [0.30, 0.40,  0.70, 0.40,  0.50, 0.58,  0.50, 0.73];

  FX.register({
    id: 'collage',
    name: 'COLLAGE',
    desc: 'Face fragments cut with flat colour blocks',
    params: ['Grid', 'Mix', 'Zoom'],

    draw: function (ctx, f) {
      var p = f.p;
      var face = f.faces.length ? f.faces[0] : centreFace(f);
      var s = face.s;

      ctx.save();
      ctx.fillStyle = '#0a0a0a';
      ctx.fillRect(0, 0, f.W, f.H);

      // composition area ~2.2x the face box, clipped to the canvas
      var areaS = s * 2.2;
      var rect = f.clampRect(face.cx - areaS * 0.5, face.cy - areaS * 0.5, areaS, areaS);
      if (!rect) { ctx.restore(); return; }
      var ax = rect[0], ay = rect[1], aw = rect[2], ah = rect[3];
      if (aw < 8 || ah < 8) { ctx.restore(); return; }

      var cols = 4 + Math.floor(p.a * 10.999);       // 4..14 across
      var cellW = aw / cols;
      var rows = Math.max(1, Math.round(ah / cellW));
      var cellH = ah / rows;
      var total = cols * rows;

      var seed = (face.seed | 0) * 104729;
      var shuffle = Math.floor(f.frame / 50) * 7;     // reshuffle every ~50 frames
      var faceRatio = 0.18 + p.b * 0.74;              // share of cells that are crops
      var cropF = 0.62 - p.c * 0.44;                  // crop size as a fraction of s

      for (var i = 0; i < total; i++) {
        var col = i % cols, row = (i / cols) | 0;
        var x0 = ax + Math.round(col * cellW), x1 = ax + Math.round((col + 1) * cellW);
        var y0 = ay + Math.round(row * cellH), y1 = ay + Math.round((row + 1) * cellH);
        var dw = x1 - x0, dh = y1 - y0;
        if (dw < 1 || dh < 1) continue;

        var k = seed + i + shuffle;
        if (f.rnd(k) < faceRatio) {
          var r1 = f.rnd(k + 101), r2 = f.rnd(k + 202), r3 = f.rnd(k + 303);
          var cw = s * cropF * (0.75 + 0.5 * r3);
          var ccx = face.x + s * (0.12 + 0.76 * r1);
          var ccy = face.y + s * (0.10 + 0.80 * r2);
          // at high Zoom, pull the sub-region toward an eye / nose / mouth landmark
          var li = ((r3 * 4) | 0) * 2;
          ccx += (face.x + s * LM[li] - ccx) * p.c;
          ccy += (face.y + s * LM[li + 1] - ccy) * p.c;
          coverDraw(ctx, f.src, ccx - cw * 0.5, ccy - cw * 0.5, cw, cw, x0, y0, dw, dh);
        } else {
          ctx.fillStyle = PALETTE[(f.rnd(k + 404) * PAL_N) | 0];
          ctx.fillRect(x0, y0, dw, dh);
        }
      }
      ctx.restore();
    }
  });

  // ===========================================================================
  // 3. SMEAR — liquid horizontal drag across the eye/mouth band
  // ===========================================================================

  FX.register({
    id: 'smear',
    name: 'SMEAR',
    desc: 'Liquid horizontal drag across the face',
    params: ['Band', 'Pull', 'Freq'],

    draw: function (ctx, f) {
      var n = f.faces.length;
      if (!n) return;
      if (n > 3) n = 3;

      var p = f.p;
      var freq = 0.012 + p.c * 0.09;
      var maxX = f.W;
      // Bound the row loop: big faces get thicker strips so cost stays flat.
      var rowBudget = n > 1 ? 140 : 200;

      ctx.save();
      for (var fi = 0; fi < n; fi++) {
        var face = f.faces[fi];
        var s = face.s;
        var regW = s * 1.2;
        var rx = face.cx - regW * 0.5;
        var eyeY = face.y + 0.40 * s;

        // band height as a fraction of the (expanded) face height, centred on the eyes
        var half = (0.10 + p.a * 0.62) * s * 1.2;
        var yTop = Math.max(0, Math.floor(eyeY - half));
        var yBot = Math.min(f.H - 1, Math.ceil(eyeY + half));
        if (yBot - yTop < 2) continue;

        var step = Math.max(1, Math.ceil((yBot - yTop) / rowBudget));
        var pull = 0.15 + p.b * 0.95;

        for (var y = yTop; y < yBot; y += step) {
          var sh = Math.min(step, f.H - y);
          if (sh <= 0) break;

          var u = (y + sh * 0.5 - eyeY) / half;      // -1 .. 1 across the band
          var ease = 1 - u * u;                       // 0 at the band edges = clean seam
          if (ease <= 0.001) continue;

          var ph = y * freq + f.t * 1.7;
          var wob = Math.sin(ph) * 0.65 + Math.sin(ph * 0.53 + f.t * 0.9) * 0.35;

          // thin source strip -> wide destination = horizontal stretch
          var stretch = 1 + ease * pull * 7 * (0.3 + 0.7 * Math.abs(wob));
          var thin = regW / stretch;
          if (thin < 2) thin = 2;
          if (thin > maxX) thin = maxX;

          var sx = rx + (regW - thin) * (0.5 + 0.5 * wob); // pull origin rides the wave
          sx = clamp(sx, 0, maxX - thin);

          ctx.drawImage(f.src, sx, y, thin, sh, rx, y, regW, sh);
        }

        // faint vertical streaks to sell the wet drag
        var bandH = yBot - yTop;
        var seed = face.seed | 0;
        for (var i = 0; i < 6; i++) {
          var base = f.rnd(seed * 13 + i * 5);
          var drift = f.t * 0.035 * (i % 2 ? 1 : -1);
          var pos = base + drift;
          pos = pos - Math.floor(pos);                 // wrap into 0..1
          var lw = 1 + (f.rnd(seed * 17 + i) > 0.6 ? 1 : 0);
          var light = f.rnd(seed * 23 + i) > 0.5;
          ctx.globalAlpha = (0.05 + 0.09 * f.rnd(seed * 29 + i)) * (0.35 + 0.65 * p.b);
          ctx.fillStyle = light ? '#ffffff' : '#000000';
          ctx.fillRect(rx + regW * pos, yTop, lw, bandH);
        }
        ctx.globalAlpha = 1;
      }
      ctx.restore();
    }
  });

  // ===========================================================================
  // 4. STRETCH — vertical taffy elongation of the skull
  // ===========================================================================

  FX.register({
    id: 'stretch',
    name: 'STRETCH',
    desc: 'Skull pulled upward like taffy',
    params: ['Pull', 'Taper', 'Wobble'],

    draw: function (ctx, f) {
      var n = f.faces.length;
      if (!n) return;
      if (n > 3) n = 3;

      var p = f.p;
      var elong = 1 + p.a * 3;                 // 1x .. 4x
      var wfreq = 0.008 + p.c * 0.042;
      var W = f.W, H = f.H;

      ctx.save();
      for (var fi = 0; fi < n; fi++) {
        var face = f.faces[fi];
        var s = face.s;

        var headTop = face.y - 0.28 * s;
        var splitY = face.y + 0.40 * s;        // eye line: bottom anchor of the column
        var mouthY = face.y + 0.73 * s;
        var srcH = splitY - headTop;
        if (srcH < 4) continue;

        var destH = srcH * elong;
        var srcW = s * 1.05;
        var wobAmp = p.c * s * 0.4;

        var strips = clamp(Math.round(destH / 8), 20, 72) | 0;
        var inv = 1 / strips;

        /* Vertical mapping m(n) = 1 - (1-n)^elong maps the dest column back onto
         * the source band. Its slope at the bottom is exactly `elong`, which makes
         * the local magnification 1:1 there — the jaw stays anchored — and grows
         * without bound toward the top, so the crown smears into a long pull. */
        for (var i = strips - 1; i >= 0; i--) {   // top strip first, bottom last
          var n0 = i * inv, n1 = (i + 1) * inv;
          var m0 = 1 - Math.pow(1 - n0, elong);
          var m1 = 1 - Math.pow(1 - n1, elong);

          var sy = splitY - m1 * srcH;
          var sh = (m1 - m0) * srcH;
          if (sh < 0.5) sh = 0.5;
          if (sy < 0) { sh += sy; sy = 0; }
          if (sh < 0.5 || sy >= H) continue;
          if (sy + sh > H) sh = H - sy;

          var dy = splitY - n1 * destH;
          var dh = (n1 - n0) * destH + 1;       // +1px overlap kills strip seams

          // taper: the column narrows as it rises (to ~40% at full Taper)
          var mid = (n0 + n1) * 0.5;
          var wScale = 1 - p.b * 0.6 * mid;
          // horizontal wobble driven by destination height
          var wob = Math.sin(dy * wfreq + f.t * 1.6) * wobAmp * mid;

          var sx = face.cx - srcW * 0.5;
          var sw = srcW;
          if (sw > W) { sw = W; }
          var csx = clamp(sx, 0, W - sw);
          var shift = csx - sx;                  // keep source/dest in register
          if (sw < 2) continue;

          var dw = sw * wScale;
          var dx = face.cx + wob + shift * wScale - dw * 0.5;

          // fade the last quarter so the pull dissolves instead of cutting off
          ctx.globalAlpha = mid < 0.75 ? 1 : 1 - ((mid - 0.75) / 0.25) * 0.65;
          ctx.drawImage(f.src, csx, sy, sw, sh, dx, dy, dw, dh);
        }
        ctx.globalAlpha = 1;

        // Re-lay the untouched lower face ON TOP of the column's bottom seam:
        // a short alpha ramp, then the real thing at full opacity.
        var blendH = s * 0.22;
        var bx = clamp(face.cx - srcW * 0.5, 0, Math.max(0, W - srcW));
        var bw = Math.min(srcW, W);
        var steps = 5, sliceH = blendH / steps;
        for (var k = 0; k < steps; k++) {
          var by = splitY - blendH + k * sliceH;
          if (by < 0 || by + sliceH > H) continue;
          ctx.globalAlpha = (k + 1) / (steps + 1);
          ctx.drawImage(f.src, bx, by, bw, sliceH, bx, by, bw, sliceH);
        }
        ctx.globalAlpha = 1;

        var ly = Math.max(0, splitY);
        var lh = Math.min(H - ly, (mouthY + s * 0.5) - ly);
        if (lh > 0) ctx.drawImage(f.src, bx, ly, bw, lh, bx, ly, bw, lh);
      }
      ctx.restore();
    }
  });

})();
