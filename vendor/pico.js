'use strict';
/*
 * pico.js — object detection runtime (Nenad Markus et al., "Object Detection with
 * Pixel Intensity Comparisons Organized in Decision Trees"). MIT licensed.
 *
 * A cascade of depth-limited decision trees whose only primitive is "is pixel A
 * darker than pixel B". No convolutions, no matrix math, no WASM, no model
 * framework — which is why the entire detector is this file plus a 234 KB binary.
 */
var pico = (function () {

  /* Decode the binary cascade into a classify function. */
  function unpackCascade(bytes) {
    var dview = new DataView(new ArrayBuffer(4));
    var p = 8; // skip version number + training metadata

    function i32() {
      dview.setUint8(0, bytes[p]); dview.setUint8(1, bytes[p + 1]);
      dview.setUint8(2, bytes[p + 2]); dview.setUint8(3, bytes[p + 3]);
      p += 4; return dview.getInt32(0, true);
    }
    function f32() {
      dview.setUint8(0, bytes[p]); dview.setUint8(1, bytes[p + 1]);
      dview.setUint8(2, bytes[p + 2]); dview.setUint8(3, bytes[p + 3]);
      p += 4; return dview.getFloat32(0, true);
    }

    var tdepth = i32();
    var ntrees = i32();

    var tcodesLs = [], tpredsLs = [], threshLs = [];
    var nodesPerTree = 4 * Math.pow(2, tdepth) - 4;

    for (var t = 0; t < ntrees; ++t) {
      // Internal nodes: 4 signed bytes each (row1, col1, row2, col2), with a
      // 4-byte pad so node indices can be 1-based.
      tcodesLs.push(0, 0, 0, 0);
      Array.prototype.push.apply(tcodesLs, bytes.slice(p, p + nodesPerTree));
      p += nodesPerTree;
      // Leaf predictions.
      for (var i = 0; i < Math.pow(2, tdepth); ++i) tpredsLs.push(f32());
      // Early-exit threshold after this tree.
      threshLs.push(f32());
    }

    var tcodes = new Int8Array(tcodesLs);
    var tpreds = new Float32Array(tpredsLs);
    var thresh = new Float32Array(threshLs);
    var pow2tdepth = Math.pow(2, tdepth) >> 0;

    // r, c, s in pixels; pixels is a grayscale Uint8Array with row stride ldim.
    return function classifyRegion(r, c, s, pixels, ldim) {
      r = 256 * r;
      c = 256 * c;
      var root = 0, o = 0.0;

      for (var i = 0; i < ntrees; ++i) {
        var idx = 1;
        for (var j = 0; j < tdepth; ++j) {
          // '>> 8' is an integer divide by 256 — meaningfully faster than Math.floor here.
          idx = 2 * idx + (
            pixels[((r + tcodes[root + 4 * idx + 0] * s) >> 8) * ldim + ((c + tcodes[root + 4 * idx + 1] * s) >> 8)] <=
            pixels[((r + tcodes[root + 4 * idx + 2] * s) >> 8) * ldim + ((c + tcodes[root + 4 * idx + 3] * s) >> 8)]
          );
        }
        o += tpreds[pow2tdepth * i + idx - pow2tdepth];
        if (o <= thresh[i]) return -1; // cascade rejects early — this is the speed
        root += 4 * pow2tdepth;
      }
      return o - thresh[ntrees - 1];
    };
  }

  /* Sliding window over position and scale. */
  function runCascade(image, classify, params) {
    var pixels = image.pixels, nrows = image.nrows, ncols = image.ncols, ldim = image.ldim;
    var scale = params.minsize;
    var dets = [];

    while (scale <= params.maxsize) {
      var step = Math.max(params.shiftfactor * scale, 1) >> 0;
      var offset = (scale / 2 + 1) >> 0;
      for (var r = offset; r <= nrows - offset; r += step) {
        for (var c = offset; c <= ncols - offset; c += step) {
          var q = classify(r, c, scale, pixels, ldim);
          if (q > 0.0) dets.push([r, c, scale, q]);
        }
      }
      scale *= params.scalefactor;
    }
    return dets;
  }

  /* Intersection-over-union of two square detections [r, c, s, q]. */
  function iou(a, b) {
    var r0 = Math.max(a[0] - a[2] / 2, b[0] - b[2] / 2);
    var r1 = Math.min(a[0] + a[2] / 2, b[0] + b[2] / 2);
    var c0 = Math.max(a[1] - a[2] / 2, b[1] - b[2] / 2);
    var c1 = Math.min(a[1] + a[2] / 2, b[1] + b[2] / 2);
    var inter = Math.max(0, r1 - r0) * Math.max(0, c1 - c0);
    return inter / (a[2] * a[2] + b[2] * b[2] - inter);
  }

  /*
   * Greedy non-maximum suppression. Note the returned q is the SUM of the
   * cluster's scores, not the mean — so accumulating detections over several
   * frames before clustering lets a stable true face out-score a one-frame
   * false positive. That is what the detection memory below is for.
   */
  function clusterDetections(dets, iouThreshold) {
    dets = dets.slice().sort(function (a, b) { return b[3] - a[3]; });
    var assigned = new Array(dets.length).fill(0);
    var clusters = [];
    for (var i = 0; i < dets.length; ++i) {
      if (assigned[i]) continue;
      var r = 0, c = 0, s = 0, q = 0, n = 0;
      for (var j = i; j < dets.length; ++j) {
        if (!assigned[j] && iou(dets[i], dets[j]) > iouThreshold) {
          assigned[j] = 1;
          r += dets[j][0]; c += dets[j][1]; s += dets[j][2]; q += dets[j][3]; n++;
        }
      }
      clusters.push([r / n, c / n, s / n, q]);
    }
    return clusters;
  }

  /* Ring buffer of the last `size` frames of raw detections. */
  function detectionMemory(size) {
    var frames = [], idx = 0;
    for (var i = 0; i < size; i++) frames.push([]);
    return function (dets) {
      frames[idx] = dets;
      idx = (idx + 1) % size;
      var all = [];
      for (var i = 0; i < size; i++) Array.prototype.push.apply(all, frames[i]);
      return all;
    };
  }

  return {
    unpackCascade: unpackCascade,
    runCascade: runCascade,
    clusterDetections: clusterDetections,
    detectionMemory: detectionMemory
  };
})();
