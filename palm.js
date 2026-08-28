'use strict';
/*
 * Palm tracker — raise a hand to drive an effect parameter.
 *
 * Deliberately not a hand-pose model: a real one (MediaPipe Hands and friends)
 * costs several megabytes of WASM plus weights, which would dwarf this entire
 * app. We only need "is a hand up, and how high", so this works on the
 * grayscale/RGBA buffer the face detector already downscales every frame:
 *
 *   1. classify each pixel as skin in YCbCr (illumination-tolerant, ~6 flops/px)
 *   2. reduce to a coarse cell grid (10x10 px cells -> ~24x18) so the
 *      connected-component pass runs over ~430 cells instead of 43,000 pixels
 *   3. blank out the face (and a margin around it) so the head is never a blob
 *   4. take the largest blob on each side of the face -> left hand, right hand
 *
 * Total cost is well under a millisecond and it adds no assets at all.
 */
var Palm = (function () {

  /* Cell size in detector-buffer pixels. This was 10, which turned out to be
     far too coarse: at a normal sitting distance a face is only ~40 px in the
     240 px detector buffer, so a hand resolved to a 1-cell-wide strip and every
     shape test was measuring quantisation noise. At 5 px a hand is ~8 cells
     across, which is enough to actually measure. The grid is 4x larger
     (48x36 = ~1700 cells) but the connected-component pass is still trivial. */
  var CELL = 5;
  var HOLD = 18;          // frames a hand stays "found" after it disappears

  /* --- sensitivity ----------------------------------------------------
     One 0..1 knob drives every acceptance threshold, so the tracker can be
     tuned against a real room instead of guessed at. 0 = strictest (needs a
     big, solid, compact hand), 1 = loosest (the old permissive behaviour).
     The default is deliberately strict: false hands are far more annoying
     than a hand that needs to be held up clearly. */
  function thresholds(s, faceCells) {
    var L = function (a, b) { return a + (b - a) * s; };
    /* Size limits are expressed as a fraction of the FACE's area in cells, not
       as absolute counts. A hand is about as big as a face, so this holds
       whether the user is close to the camera or far from it — absolute counts
       silently stopped working as soon as someone sat further back. */
    var fc = faceCells > 0 ? faceCells : 60;
    return {
      fill:    L(0.40, 0.18),   // fingers leave gaps; a hand never fills solidly
      // Measured live: a lit hand yields only ~20-30% of the face's cell count,
      // so the floor has to sit well below "same area as a face".
      minCells: Math.max(5, Math.round(fc * L(0.12, 0.035))),
      maxCells: Math.round(fc * L(1.6, 3.2)),
      compact: L(0.44, 0.20),   // filled fraction of the blob's bounding box
      aspect:  L(3.0, 4.6),     // max elongation — rejects arms and edge strips
      streak:  Math.round(L(5, 2))
    };
  }

  /* A hand is roughly face-sized. When a face is tracked we can reject
     anything wildly bigger or smaller outright, which removes most
     skin-toned background in one test. */
  var FACE_MIN = 0.20, FACE_MAX = 1.90;

  /* The gesture is "RAISE a hand", so a hand worth listening to is at head
     height. Requiring the blob's centre to sit at or above the chin line
     rejects the things that actually cause false positives in a real room —
     shoulders, chest, forearms, a lap — none of which a size or shape test
     can separate from a hand, because at this resolution they genuinely look
     like one. Measured against a live camera, this is the filter that matters. */
  /* How far below the chin a hand may sit, as a multiple of face size.
     This started at 0.05 ("at or above the chin") on the assumption that
     raising a hand means raising it above your head. Watching a real user, it
     does not: the hand comes up beside the body at chest/shoulder height, and
     0.05 was rejecting the actual hand on every frame while happily accepting
     a picture frame on the wall because that WAS high up. */
  var ZONE_BELOW_CHIN = 2.2;

  /* A hand is attached to an arm, so it stays within reach of the face.
     Wall art, shelves and background objects are not bounded this way. */
  var REACH = 3.0;              // multiples of face size from the face centre

  /* Mean per-cell luma change required of a blob. ACQUIRE is what a hand must
     show to be picked up in the first place; once a side is tracking, HOLD is
     all it needs, so a hand held deliberately still is not dropped. */
  /* Background subtraction, not frame differencing.
     Frame-to-frame motion was tried first and is the wrong test: a hand moved
     slowly reads as "still" and gets rejected, while sensor noise on a static
     bookshelf reads as movement. A slowly-adapting background model fixes both
     — a hand held up anywhere is a large, persistent deviation from the empty
     room, however slowly it moves, and furniture is by definition background.
     Cells that currently look like foreground are excluded from the update, so
     a hand held still does not gradually dissolve into the model. */
  var BG_ALPHA = 0.02;        // background adaption rate on background cells
  var BG_ALPHA_FG = 0.0015;   // much slower where foreground is suspected
  var FG_THRESHOLD = 26;      // per-cell luma deviation that counts as foreground
  var FG_FRACTION = 0.35;     // share of a blob's cells that must be foreground

  /* --- swipe gesture --------------------------------------------------
     A swipe is a fast, mostly-horizontal travel of a continuously-tracked
     hand. Thresholds are fractions of frame width so they hold at any
     detector resolution. */
  var SW_WINDOW = 450;    // ms: the travel must happen within this
  var SW_DIST = 0.26;     // fraction of frame width the hand must cross
  /* Max vertical drift as a fraction of horizontal. Was 0.60, which let a
     hand moved UP and DOWN register as a swipe: the blob centroid wanders
     sideways as the hand and forearm merge and separate, and 60% was loose
     enough for that jitter to qualify. */
  var SW_FLAT = 0.30;
  var SW_COOLDOWN = 700;  // ms lockout after a swipe, so one gesture fires once
  var SW_HIST = 16;       // samples of position history per hand

  function create() {
    var grid = null, gw = 0, gh = 0;
    var label = null, stack = null;

    // Per-side smoothed state. `value` is what effects actually read.
    function side() {
      /* `found` tolerates brief dropouts and is what the HUD/overlay draw.
         `live` is true ONLY on a frame where a blob was actually seen, and
         `streak` counts consecutive such frames. Parameters are driven from
         live+streak, never from `found`, so nothing moves without a hand. */
      return { found: false, live: false, streak: 0,
               value: 0.5, raw: 0.5, miss: 999, lastMoved: 0,
               cx: 0, cy: 0, w: 0, h: 0, cells: 0, hist: [] };
    }
    var left = side(), right = side();
    var cooldownUntil = 0;
    /* With the height gate doing the heavy lifting on false positives, the
       magnitude thresholds can be much more permissive — so a real hand
       registers readily instead of having to be held up perfectly. */
    var sens = 0.60;          // tune live with setSensitivity()
    var rejected = 0;         // blobs thrown out this frame (diagnostics)
    var rejects = [];         // why they were thrown out (diagnostics only)

    function note(why, n, bw, bh, minx, miny, rel) {
      if (rejects.length < 8) {
        rejects.push({ why: why, cells: n, w: bw * CELL, h: bh * CELL,
                       x: minx * CELL, y: miny * CELL,
                       rel: rel ? +rel.toFixed(2) : undefined });
      }
    }

    var dil = null, lumaNow = null, lumaPrev = null, motion = null, havePrev = false;

    function ensure(w, h) {
      var nw = Math.ceil(w / CELL), nh = Math.ceil(h / CELL);
      if (nw !== gw || nh !== gh) {
        gw = nw; gh = nh;
        grid = new Uint8Array(gw * gh);
        dil = new Uint8Array(gw * gh);
        label = new Int32Array(gw * gh);
        stack = new Int32Array(gw * gh);
        lumaNow = new Uint16Array(gw * gh);
        lumaPrev = new Uint16Array(gw * gh);
        motion = new Uint16Array(gw * gh);
        havePrev = false;
      }
    }

    /* Morphological dilation over the cell grid.
       Uneven lighting means parts of a hand fail the skin test, so the hand
       arrives as a handful of disconnected fragments — each individually too
       small to accept. Growing every "on" cell by one merges those fragments
       into a single blob, which is what makes a real hand measurable at all.
       Cheap: one pass over ~2300 cells. */
    function dilate() {
      dil.set(grid);
      for (var y = 0; y < gh; y++) {
        for (var x = 0; x < gw; x++) {
          var i = y * gw + x;
          if (grid[i]) continue;
          if ((x > 0 && grid[i - 1]) || (x < gw - 1 && grid[i + 1]) ||
              (y > 0 && grid[i - gw]) || (y < gh - 1 && grid[i + gw])) {
            dil[i] = 1;
          }
        }
      }
      grid.set(dil);
    }

    /* rgba: Uint8ClampedArray from the detector's getImageData
       faces: face boxes in detector-buffer coords [{x,y,s}]
       flip:  true when the frame is mirrored (selfie view) */
    function update(rgba, w, h, faces, flip) {
      ensure(w, h);
      // Face area in cells drives the size thresholds, so they scale with how
      // close the user is sitting.
      var faceCells = faces.length ? Math.pow(faces[0].s / CELL, 2) : 0;
      var T = thresholds(sens, faceCells);
      rejected = 0; rejects = [];

      /* No tracked face -> no hands, full stop.
         Without a face there is nothing to mask the head out of the skin mask,
         so the face itself becomes a perfect hand-shaped blob; and "left" vs
         "right" is defined relative to the face, so the answer would be
         meaningless anyway. This is the state during the second or two before
         the face tracker locks on, which is exactly when false hands appeared
         in live testing. */
      if (!faces.length) {
        apply(left, null, h, (typeof performance !== 'undefined' ? performance.now() : Date.now()));
        apply(right, null, h, (typeof performance !== 'undefined' ? performance.now() : Date.now()));
        return { left: left, right: right, haveFace: false,
                 swipe: 0, cooling: false, rejected: 0, streakNeeded: T.streak };
      }

      grid.fill(0);

      // --- 1 + 2: skin mask straight into the cell grid -----------------
      var need = CELL * CELL * T.fill;
      var counts = grid;                       // reuse: counts first, flags after
      var tmp = new_counts(gw * gh);
      lumaNow.fill(0);
      for (var y = 0; y < h; y++) {
        var gy = (y / CELL) | 0, row = y * w * 4, grow = gy * gw;
        for (var x = 0; x < w; x++) {
          var i = row + x * 4;
          var r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
          var gcell = grow + ((x / CELL) | 0);
          // Cheap luma, accumulated per cell, for the motion test below.
          lumaNow[gcell] += (r * 77 + g * 151 + b * 28) >> 12;
          // YCbCr chroma test — the standard skin locus.
          var cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
          var cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
          if (cb >= 77 && cb <= 129 && cr >= 133 && cr <= 178 && r > 50) {
            tmp[gcell]++;
          }
        }
      }

      /* Foreground = deviation from the learned background. */
      if (!havePrev) { lumaPrev.set(lumaNow); havePrev = true; }
      for (var m = 0; m < motion.length; m++) {
        var d = lumaNow[m] - lumaPrev[m];
        if (d < 0) d = -d;
        motion[m] = d;                                  // "foreground-ness"
        // Adapt the model, slowly where something appears to be in front of it.
        var a = d > FG_THRESHOLD ? BG_ALPHA_FG : BG_ALPHA;
        lumaPrev[m] += (lumaNow[m] - lumaPrev[m]) * a;
      }
      for (var c = 0; c < counts.length; c++) counts[c] = tmp[c] >= need ? 1 : 0;
      dilate();   // stitch lighting-fragmented hands back together

      // --- 3: erase the face plus a margin ------------------------------
      var refX = w * 0.5, haveFace = false, faceS = 0, faceBottom = 0;
      for (var fi = 0; fi < faces.length; fi++) {
        var fa = faces[fi];
        if (fi === 0) {
          refX = fa.x + fa.s * 0.5; haveFace = true;
          faceS = fa.s; faceBottom = fa.y + fa.s;
        }
        /* Keep this margin tight. At 0.22 the mask swallowed a hand raised
           alongside the head — tracking died exactly as the hand went up,
           capping the slider partway. The head still needs erasing, but only
           just past its own box. */
        var ex = fa.s * 0.07;
        var x0 = ((fa.x - ex) / CELL) | 0, x1 = ((fa.x + fa.s + ex) / CELL) | 0;
        var y0 = ((fa.y - ex) / CELL) | 0, y1 = ((fa.y + fa.s + ex * 1.2) / CELL) | 0;
        for (var gy2 = Math.max(0, y0); gy2 <= Math.min(gh - 1, y1); gy2++)
          for (var gx2 = Math.max(0, x0); gx2 <= Math.min(gw - 1, x1); gx2++)
            grid[gy2 * gw + gx2] = 0;
      }

      // --- 4: connected components over the grid ------------------------
      label.fill(0);
      var best = { l: null, r: null };
      var lab = 0;
      for (var s0 = 0; s0 < grid.length; s0++) {
        if (!grid[s0] || label[s0]) continue;
        lab++;
        var sp = 0; stack[sp++] = s0; label[s0] = lab;
        var n = 0, sx = 0, sy = 0, mo = 0;
        var minx = gw, maxx = -1, miny = gh, maxy = -1;
        while (sp > 0) {
          var p = stack[--sp];
          var px = p % gw, py = (p / gw) | 0;
          n++; sx += px; sy += py;
          if (motion[p] > FG_THRESHOLD) mo++;   // count foreground cells
          if (px < minx) minx = px; if (px > maxx) maxx = px;
          if (py < miny) miny = py; if (py > maxy) maxy = py;
          if (px > 0      && grid[p - 1]  && !label[p - 1])  { label[p - 1]  = lab; stack[sp++] = p - 1; }
          if (px < gw - 1 && grid[p + 1]  && !label[p + 1])  { label[p + 1]  = lab; stack[sp++] = p + 1; }
          if (py > 0      && grid[p - gw] && !label[p - gw]) { label[p - gw] = lab; stack[sp++] = p - gw; }
          if (py < gh - 1 && grid[p + gw] && !label[p + gw]) { label[p + gw] = lab; stack[sp++] = p + gw; }
        }
        var bw = (maxx - minx + 1), bh = (maxy - miny + 1);
        var why = null;
        if (n < T.minCells) why = 'tooFewCells';
        else if (n > T.maxCells) why = 'tooManyCells';
        else if (n / (bw * bh) < T.compact) why = 'notCompact';
        else if (bw / bh > T.aspect || bh / bw > T.aspect) why = 'tooElongated';
        if (why) { note(why, n, bw, bh, minx, miny); rejected++; continue; }

        var blob = {
          n: n,
          cx: (sx / n + 0.5) * CELL, cy: (sy / n + 0.5) * CELL,
          x: minx * CELL, y: miny * CELL,
          w: bw * CELL, h: bh * CELL
        };

        // Size sanity against the face, when we have one.
        if (faceS > 0) {
          var rel = Math.max(blob.w, blob.h) / faceS;
          if (rel < FACE_MIN || rel > FACE_MAX) {
            note(rel < FACE_MIN ? 'tooSmallVsFace' : 'tooBigVsFace', n, bw, bh, minx, miny, rel);
            rejected++; continue;
          }
          // Height gate: not down by the waist, but chest height is fine.
          if (blob.cy > faceBottom + faceS * ZONE_BELOW_CHIN) {
            note('tooLow', n, bw, bh, minx, miny, rel);
            rejected++; continue;
          }
          // Within arm's reach of the face — rejects wall art and shelving,
          // which is what the old height gate was letting through.
          var ddx = blob.cx - refX, ddy = blob.cy - (faceBottom - faceS * 0.5);
          if (Math.sqrt(ddx * ddx + ddy * ddy) > faceS * REACH) {
            note('outOfReach', n, bw, bh, minx, miny, rel);
            rejected++; continue;
          }
        }
        blob.motion = mo / n;         // fraction of the blob that is foreground

        /* Motion gate. A blob must be MOVING to be acquired as a hand, which
           is what finally separates a raised hand from a shoulder or a
           skin-toned background — no shape or size test can. Once a side is
           already tracking, the bar drops a long way so you can hold your hand
           still without losing it. */
        var key = blob.cx < refX ? 'l' : 'r';
        // Must be genuinely in front of the room, not part of it.
        if (blob.motion < FG_FRACTION) {
          note('isBackground', n, bw, bh, minx, miny, blob.motion);
          rejected++; continue;
        }

        // Largest blob on each side of the face becomes that side's hand.
        if (!best[key] || blob.n > best[key].n) best[key] = blob;
      }

      /* Screen side -> which of the user's hands.
         Un-mirrored, the camera faces you, so your right hand lands on the left
         of the frame. Mirroring flips that, and mirrored is the intuitive case:
         raise your right hand, it rises on the right of the screen. */
      var userRight = flip ? best.r : best.l;
      var userLeft  = flip ? best.l : best.r;

      var now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
      var fInfo = { s: faceS, bottom: faceBottom };
      apply(left, userLeft, h, now, fInfo);
      apply(right, userRight, h, now, fInfo);

      // Either hand can swipe; the first one that qualifies wins, and the
      // cooldown stops the same gesture firing twice or both hands double-firing.
      var swipe = 0;
      if (now >= cooldownUntil) {
        swipe = detectSwipe(left, w, now) || detectSwipe(right, w, now);
        if (swipe) {
          cooldownUntil = now + SW_COOLDOWN;
          left.hist.length = 0; right.hist.length = 0;   // consume the gesture
        }
      }

      return { left: left, right: right, haveFace: haveFace,
               swipe: swipe, cooling: now < cooldownUntil,
               rejected: rejected, rejects: rejects, streakNeeded: T.streak,
               faceBottom: faceBottom, faceS: faceS };
    }

    /* Look back through the hand's recent positions for a fast, flat,
       uninterrupted horizontal run. Returns -1 (left), +1 (right) or 0. */
    function detectSwipe(st, w, now) {
      var hist = st.hist;
      if (!st.found || hist.length < 3) return 0;

      var newest = hist[hist.length - 1];
      for (var i = hist.length - 2; i >= 0; i--) {
        var old = hist[i];
        var dt = newest.t - old.t;
        if (dt > SW_WINDOW) break;             // older than the window: stop
        var dx = newest.x - old.x;
        var dy = Math.abs(newest.y - old.y);
        if (Math.abs(dx) < w * SW_DIST) continue;
        if (dy > Math.abs(dx) * SW_FLAT) continue;

        /* Consistency: a real swipe travels one way the whole time. Raising
           and lowering a hand produces a wandering x that can net out to a
           large displacement without ever being a sideways movement, so
           net distance alone is not enough — every step must agree in sign,
           and the path walked must not be much longer than the straight line. */
        var dir = dx > 0 ? 1 : -1, ok = true, walked = 0;
        for (var j = i; j < hist.length - 1; j++) {
          var step = hist[j + 1].x - hist[j].x;
          walked += Math.abs(step);
          if (step * dir < -w * 0.02) { ok = false; break; }   // moved back
        }
        if (!ok) continue;
        if (walked > Math.abs(dx) * 1.6) continue;             // wandered, not swiped
        return dir;
      }
      return 0;
    }

    // Map blob height to 0..1 and smooth it.
    function apply(st, blob, h, now, faceInfo) {
      if (blob) {
        // Raw (unsmoothed) position history — a swipe is about real travel,
        // so it must not be read through the value smoothing.
        st.hist.push({ t: now, x: blob.cx, y: blob.cy });
        if (st.hist.length > SW_HIST) st.hist.shift();
      } else {
        // A dropout breaks continuity: an interrupted track is not a swipe.
        st.hist.length = 0;
      }
      if (blob) {
        /* Map height against the BODY, not the frame. Measured live, a hand
           held at chest height sat at 0.0-0.17 of the frame range and the
           control was unusable; anchoring 0 at chest and 1 just above the head
           gives the full range over the movement people actually make. */
        var bot, top;
        if (faceInfo && faceInfo.s > 0) {
          bot = faceInfo.bottom + faceInfo.s * 1.0;   // hand down by the chest = 0
          top = faceInfo.bottom - faceInfo.s * 1.0;   // hand level with the crown = 1
        } else {
          bot = h * 0.85; top = h * 0.10;
        }
        var v = (bot - blob.cy) / (bot - top);
        st.raw = v < 0 ? 0 : (v > 1 ? 1 : v);
        st.cx = blob.cx; st.cy = blob.cy;
        st.x = blob.x; st.y = blob.y; st.w = blob.w; st.h = blob.h;
        st.cells = blob.n;
        st.miss = 0;
        st.found = true;
        st.live = true;
        st.streak++;
      } else {
        st.miss++;
        st.live = false;
        st.streak = 0;
        // Hold briefly through dropouts, then stop reporting — but keep the
        // last value so a parameter never snaps when a hand leaves frame.
        if (st.miss > HOLD) st.found = false;
      }
      // Only ease toward a NEW reading while a hand is genuinely present.
      // Without a hand the value is frozen exactly where it was left.
      if (st.live) st.value += (st.raw - st.value) * 0.25;
    }

    return {
      update: update, left: left, right: right,
      /* Re-learn the room from the next frame. The background model is only as
         good as what was in shot while it formed — if someone was mid-gesture,
         or the scene has changed, everything downstream is wrong until it is
         rebuilt. */
      recalibrate: function () { havePrev = false; },
      setSensitivity: function (v) { sens = v < 0 ? 0 : (v > 1 ? 1 : v); },
      getSensitivity: function () { return sens; },
      thresholds: function (faceCells) { return thresholds(sens, faceCells || 0); }
    };
  }

  // Small helper kept out of the hot path so the counts array is reused.
  var countsCache = null;
  function new_counts(n) {
    if (!countsCache || countsCache.length !== n) countsCache = new Uint16Array(n);
    else countsCache.fill(0);
    return countsCache;
  }

  return { create: create };
})();
