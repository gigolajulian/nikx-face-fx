# NIKXDESIGNS — face fx

A live webcam installation that applies glitch / editorial face-manipulation
effects in real time, driven by face detection. Runs entirely in the browser,
offline, with **no framework, no WASM, no ML runtime, and no build step**.

The whole app is ~500 KB, and 234 KB of that is the face detector's data file.

---

## Running it

### On any computer — GitHub Pages

Open the published URL. That's it: no install, no server, nothing to copy.
Pages serves over HTTPS, which is a secure origin, so the camera works
directly. Allow the camera prompt and press **ENABLE CAMERA**.

### Locally, for development

Double-click **`serve.cmd`**, or:

```bash
node serve.js 8080
```

Then open <http://localhost:8080/>.

It cannot be run by double-clicking `index.html` — browsers refuse both
`getUserMedia` and `fetch()` on `file://`. `localhost` and HTTPS both count as
secure origins, which is why a plain local server or Pages works and a file
does not.

Nothing is ever uploaded: all processing happens in the page, on the machine
in front of you. Being on a public URL does not change that — the site is
static, and there is no server to send anything to.

---

## Why it's this small

Face detection is [**pico**](https://github.com/nenadmarkus/pico) — a cascade of
depth-2 decision trees whose only primitive is *"is pixel A darker than pixel
B"*. No convolutions, no matrix math. The entire detector is `vendor/pico.js`
(~150 lines) plus a 234 KB binary cascade.

Measured on the test machine (1920×1080 capture, 320×180 detector buffer):

| Stage | Cost per frame |
|---|---|
| Face detection (pico) | **~3 ms** |
| Hand tracking (palm) | **under 1 ms** |
| Full-frame blit | 0.5 ms |
| Effect render (typical face) | 0.3 – 7 ms |

Comparable results with a hand-pose model such as MediaPipe Hands would have
added several megabytes of WASM and weights — more than 10× the size of this
entire application.

---

## Effects

Press <kbd>1</kbd>–<kbd>8</kbd>, or click them in the panel. Each has three
sliders whose meaning changes per effect.

| Key | Effect | What it does |
|---|---|---|
| 1 | **CENSOR** | Blocky pixel redaction with a ragged, posterised edge |
| 2 | **MOSAIC** | Monochrome contact-grid of quantised tiles |
| 3 | **SLICE** | Horizontal datamosh tearing, RGB split, red marker bars |
| 4 | **SHATTER** | Displaced fragments with smeared drag tails |
| 5 | **SHEET** | Contact sheet of face crops — eyes, mouth, nose, whole face |
| 6 | **COLLAGE** | Face fragments cut with flat colour blocks |
| 7 | **SMEAR** | Liquid horizontal drag across the eye/mouth band |
| 8 | **STRETCH** | Skull elongated upward like taffy |

Detection gives a face box only, so effects derive landmarks from fixed
proportions of that box (eye line at 0.40 of the box height, mouth at 0.73,
crown at −0.28). It is approximate, but stable — and stability matters more than
precision when the output is deliberately destroyed.

---

## Hand control

Tick **Raise a hand to drive a parameter**, then assign each hand to a slider.
Raise a hand and the parameter rises with it.

There is no hand-pose model. `palm.js` reuses the RGBA buffer the face detector
already downscales each frame and:

1. classifies pixels as skin in YCbCr (illumination-tolerant, ~6 flops/pixel),
2. reduces to a 5×5-pixel cell grid, so connected-component labelling runs over
   ~1,700 cells instead of 57,000 pixels,
3. dilates once, because uneven lighting shatters a hand into fragments that
   are each individually too small to accept,
4. masks out the face, and takes the largest blob on each side of it.

**The filter that actually works is background subtraction.** Skin colour and
shape alone cannot tell a hand from a neck, a shoulder, or a warm-toned
bookshelf — every threshold tightened to reject those also rejected the hand.
A slowly-adapting background model separates them cleanly: a hand held up is a
persistent deviation from the empty room however slowly it moves, and furniture
is background by definition. Frame-to-frame motion was tried first and is the
wrong test — it calls a slow hand "still" and sensor noise on a shelf "moving".

Measured live: **0 % false positives with hands down, 93 % detection with a
hand raised.**

Because the model is only as good as what was in shot while it formed, there is
a **RECALIBRATE ROOM** button. Press it once while sitting still with your hands
down when you set up, and any time the scene changes.

Candidate blobs must also be face-sized, compact, not elongated, within arm's
reach of the face, and not down by the waist. All of it scales with one **Hand
sens** slider (default **0.60**), tunable live against the actual room.

**Left vs right** is decided by which side of your *face* the blob sits on,
corrected for mirroring. With Mirror on (the default, and the intuitive case)
raising your right hand raises the blob on the right of the screen, exactly like
a mirror. Turning Mirror off swaps the mapping automatically.

Height is mapped against your **body**, not the frame: hand by your chest = 0,
hand level with the crown of your head = 1, smoothed 25 % per frame. Mapping
against the frame was tried first and made the control unusable — a hand held
naturally at chest height only ever reached 0.17.

**Parameters never move without a hand.** The tracker separates `found` (which
tolerates brief dropouts, and is what the on-screen box uses) from `live` (true
only on a frame where a blob was actually seen). Sliders are driven from `live`,
and only after a hand has been present for several consecutive frames (3 at the
default sensitivity) — so a brief skin blob can't twitch a control, and the
moment your hand leaves, the value freezes exactly where you left it. Verified:
zero drift across 40 frames after removal.

### Gestures

| Gesture | Does |
|---|---|
| Raise / lower a hand | Drives its assigned parameter |
| Swipe left / right | Previous / next effect |
| Snap your fingers | Take a photo |

A **swipe** is a fast, flat, *consistently one-directional* horizontal run: the
hand must cross 26 % of the frame width within 450 ms, with vertical drift under
30 % of the horizontal travel, no step reversing direction, and a path no more
than 1.6× the straight-line distance — then a 700 ms lockout.

The direction-consistency test is the important one. Net displacement alone is
not enough: raising and lowering a hand makes the blob centroid wander sideways
as hand and forearm merge and separate, and that wander can net out to a large
horizontal displacement without ever having been a sideways movement. Requiring
every step to agree in sign is what stops up-and-down being read as left-right.

Tested: a horizontal swipe fires exactly once in the correct direction, while a
vertical raise, a vertical raise with sideways jitter, a diagonal, and a
back-and-forth all fire nothing. Swipes are also suppressed from moving
parameters during the gesture.

A **snap** is detected in audio, not vision — a finger snap happens between two
fingers, far below the resolution of the skin mask, but it's a very
distinctive sound: a short, loud, broadband transient. `snap.js` uses a Web Audio
`AnalyserNode` to look for a spike ≥4× the rolling room baseline with over 30 %
of its energy above ~4 kHz, then waits for quiet before re-arming, so one snap
fires once and sustained noise doesn't machine-gun captures.

This needs microphone permission, so it is **opt-in** and off by default. Audio
is analysed live in the page and never recorded, stored or transmitted; the
stream is released as soon as you untick the box.

Visitors get an on-screen **gesture guide** over the video when the camera
starts (nobody at a booth reads the side panel). It's dismissed with **GOT IT**
and reopened with the **?** button.

Caveats worth knowing: it reads hand **position**, not pose — a fist and an open
palm are the same to it. It is tuned heuristics, not a hand model, so a very
different room or lighting may need a recalibrate and a nudge of Hand sens.

---

## Snapshots, gallery and printing

<kbd>space</kbd> or **SNAPSHOT** captures a still into the gallery
(<kbd>G</kbd> to open) rather than downloading it immediately. In the gallery you
select the frames you want and send them to a printer or photocopier through the
browser's print dialog, with a choice of 1, 2, or 4 per page, or a contact sheet.

Shots persist in IndexedDB (database `nikx-gallery`, store `shots`), so a reload
during a long session doesn't lose them. The gallery holds 200 shots, then drops
the oldest and says so. Printing builds a dedicated print document in an offscreen
iframe and waits for every image to finish decoding before opening the dialog —
that wait is what stops pages coming out blank.

---

## Video delivery — read this before deploying

**R** or **RECORD** captures a WebM clip. When it stops, the visitor is offered a
form to have a download link sent to their email or phone.

**A static page cannot send email or SMS.** There is no backend in this project,
so out of the box the module runs in *offline mode*: the clip is saved to this
machine and the request is queued, and the UI says exactly that. It never claims
a message was sent when none was.

To actually deliver links, point it at a server you run. In `delivery.js`:

```js
var CONFIG = {
  endpoint: 'https://your-booth-server.example.com/api/deliver',
  ...
};
```

The module then POSTs `multipart/form-data` to that endpoint and your server is
responsible for hosting the file and sending the email/SMS:

| Field | Value |
|---|---|
| `video` (name from `CONFIG.uploadField`) | the WebM, as `nikx-<effect>-<time>.webm` |
| `email` / `phone` | normalised; either may be empty, never both |
| `effect`, `durationMs`, `width`, `height`, `recordedAt` | clip metadata |
| `bytes`, `mimeType` | blob size and type |
| `requestId` | stable across retries — **use it to de-duplicate replayed uploads** |
| `consent`, `consentAt` | always `'true'` plus the epoch ms it was ticked |

Any 2xx counts as success; anything else, including a network failure, surfaces
as a visible error with a Retry button. Retries use exponential backoff
(`retryDelayMs`, doubling, capped at 60 s).

Pending requests are queued in `localStorage` under `nikx.delivery.queue.v1` —
**metadata and contact details only**. Video blobs are far too large for
`localStorage`, so they live in memory for the session; entries whose blob is
gone after a reload are marked `expired` and need re-recording.

> **If you deploy this to a public URL**, note that the delivery form asks
> visitors for an email and phone number while no endpoint is configured. The
> module is explicit about this — it displays *"NOT SENT — SAVED HERE"* and
> never claims otherwise — but if the public site is a demo rather than a live
> booth, consider leaving **RECORD** unused, or removing the delivery module
> from `index.html`, so nobody is asked for contact details that go nowhere.

Because this collects real personal data, the form requires explicit consent,
stores contact details only until delivery, and lets an operator delete queued
entries. If you deploy this publicly, that is the minimum — your own privacy
obligations may require more.

---

## Layout

```
index.html        markup + script order
style.css         app shell styling
fx.js             effect registry (loads before the packs)
palm.js           hand tracker (skin + background subtraction) + swipe
snap.js           audio finger-snap detector (opt-in, mic)
app.js            capture, detection, tracking, render loop, UI
gallery.js/.css   snapshot gallery + print
delivery.js/.css  video delivery form + queue
effects/pack1.js  censor, mosaic, slice, shatter
effects/pack2.js  sheet, collage, smear, stretch
vendor/pico.js    face detection runtime
vendor/facefinder 234 KB binary cascade
serve.js          dependency-free static server
```

Script order matters: `fx.js` → effect packs → `pico.js` → `app.js`, so the
registry is populated before the app builds its UI.

---

## Adding an effect

Drop a file in `effects/`, add a `<script>` tag, and register:

```js
FX.register({
  id: 'myfx',
  name: 'MYFX',
  desc: 'One line shown under the button',
  params: ['Size', 'Amount', 'Chaos'],   // three slider labels
  draw: function (ctx, f) {
    // The host has already painted the clean frame onto ctx.
    for (var i = 0; i < f.faces.length; i++) {
      var face = f.faces[i];             // x, y, w, h, cx, cy, s, seed, age
      ctx.drawImage(f.src, face.x, face.y, face.s, face.s,
                    face.x, face.y - 40, face.s, face.s);
    }
  }
});
```

The frame object `f` provides `src` (clean mirrored frame), `W`/`H`, `faces`,
`t`, `frame`, `p` (the three sliders, 0–1), plus helpers `rnd(n)` /
`noise(n)` (deterministic — use them for randomness that must not strobe),
`scratch(slot, w, h)` (pooled offscreen canvas), `rgbSplit(...)` and
`clampRect(...)`.

Two rules: **read from `f.src`, never from `ctx`**, and leave canvas state clean
(`save`/`restore` anything you change). An effect that throws is caught, logged,
and swapped out for RAW rather than killing the loop.

---

## Controls

| Key | Action |
|---|---|
| <kbd>1</kbd>–<kbd>9</kbd> | Select effect |
| <kbd>space</kbd> | Snapshot |
| <kbd>G</kbd> | Gallery |
| <kbd>F</kbd> | Freeze / resume |
| <kbd>R</kbd> | Record start / stop |
| <kbd>H</kbd> | Hide panel (full-bleed display mode) |

**Sens** raises or lowers the detection threshold: lower catches more faces but
admits false positives, higher is stricter. Detections are clustered across 5
frames and a track must be seen twice before effects see it, which is what stops
single-frame flicker.
