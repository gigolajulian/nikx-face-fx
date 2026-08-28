'use strict';
/*
 * Snap-to-capture — detects a finger snap and fires a callback.
 *
 * A finger snap is essentially invisible to the hand tracker (it happens
 * between two fingers, far below the resolution of a 240x180 skin mask), but
 * it is extremely distinctive in audio: a very short, very loud, broadband
 * transient with most of its energy up high. So this listens instead.
 *
 * Uses only the built-in Web Audio API — an AnalyserNode and some arithmetic.
 * No library, no model, no assets.
 *
 * Requires microphone permission, which is why it is opt-in: nothing is
 * recorded, stored or transmitted, and the stream is released on stop().
 */
var Snap = (function () {

  var FFT = 1024;
  var COOLDOWN = 900;      // ms between accepted snaps
  var ATTACK = 4.0;        // how many times louder than the rolling baseline
  var MIN_LEVEL = 0.055;   // absolute floor, so silence can't self-trigger
  var HIGH_RATIO = 0.30;   // share of energy above ~4kHz (a snap is bright)
  var REARM = 1.8;         // level must fall back to baseline*this to re-arm

  function create(onSnap) {
    var ctx = null, stream = null, analyser = null, raf = 0;
    var timeBuf = null, freqBuf = null;
    var baseline = 0.02, armed = true, last = 0, running = false;
    var level = 0, sensitivity = 1;

    function start() {
      if (running) return Promise.resolve();
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        return Promise.reject(new Error('no microphone API'));
      }
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return Promise.reject(new Error('no Web Audio'));

      return navigator.mediaDevices.getUserMedia({
        audio: {
          // Keep the signal raw: these would flatten exactly the transient
          // we are looking for.
          echoCancellation: false, noiseSuppression: false, autoGainControl: false
        }
      }).then(function (s) {
        stream = s;
        ctx = new AC();
        analyser = ctx.createAnalyser();
        analyser.fftSize = FFT;
        analyser.smoothingTimeConstant = 0;   // we want the spike, not an average
        ctx.createMediaStreamSource(s).connect(analyser);
        timeBuf = new Uint8Array(analyser.fftSize);
        freqBuf = new Uint8Array(analyser.frequencyBinCount);
        running = true;
        if (ctx.state === 'suspended') ctx.resume();
        loop();
      });
    }

    function stop() {
      running = false;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      if (stream) stream.getTracks().forEach(function (t) { t.stop(); });
      stream = null;
      if (ctx && ctx.close) ctx.close();
      ctx = null; analyser = null;
    }

    function loop() {
      if (!running) return;
      raf = requestAnimationFrame(loop);

      analyser.getByteTimeDomainData(timeBuf);
      // RMS of the window, centred on 128.
      var sum = 0;
      for (var i = 0; i < timeBuf.length; i++) {
        var v = (timeBuf[i] - 128) / 128;
        sum += v * v;
      }
      var rms = Math.sqrt(sum / timeBuf.length);
      level = rms;

      analyser.getByteFrequencyData(freqBuf);
      // Split the spectrum at roughly 4 kHz and measure how bright it is.
      var nyq = (ctx.sampleRate || 48000) / 2;
      var split = Math.floor(freqBuf.length * (4000 / nyq));
      var lo = 0, hi = 0, k;
      for (k = 0; k < split; k++) lo += freqBuf[k];
      for (k = split; k < freqBuf.length; k++) hi += freqBuf[k];
      var bright = (lo + hi) > 0 ? hi / (lo + hi) : 0;

      var now = performance.now();
      var thresh = Math.max(MIN_LEVEL / sensitivity, baseline * ATTACK);

      if (armed && rms > thresh && bright > HIGH_RATIO && now - last > COOLDOWN) {
        armed = false;
        last = now;
        try { onSnap(); } catch (e) { console.error('snap handler threw:', e); }
      }
      // Re-arm only once the room is quiet again, so one snap fires once and a
      // sustained noise (a hand dryer, applause) does not machine-gun captures.
      if (!armed && rms < baseline * REARM) armed = true;

      // Slow baseline: tracks room tone, ignores the transient itself.
      baseline += ((rms < baseline * 2 ? rms : baseline) - baseline) * 0.02;
      if (baseline < 0.004) baseline = 0.004;
    }

    return {
      start: start,
      stop: stop,
      isRunning: function () { return running; },
      // exposed for the level meter / tuning
      state: function () { return { level: level, baseline: baseline, armed: armed }; },
      setSensitivity: function (s) { sensitivity = s; }
    };
  }

  return { create: create };
})();
