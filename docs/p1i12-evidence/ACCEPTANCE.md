# AVEP-P1-I12 — acceptance & qualification report

In-app timeline video preview (combined P-1 decoded-frame composite + P-2
transport). Base: merged main `0d5fc73`. Branch `impl/avep-p1-i12-preview`.

## Result

- Unit/integration suite: **1060 tests / 68 files green** (baseline 980/62
  → +80/+6). `npm run build` (strict `tsc -b` + vite) green.
- Live qualification `scripts/cdp-p1i12-acceptance.cjs`: **34/34 checks
  PASS**, reproduced on two consecutive fresh-runtime runs. Machine report:
  `report.json` (latest run), `log.txt` (full check log), `fatal.txt`
  (the pre-fix deadlock failure — preserved, not reclassified).

## Runtime under test

Production runtime — the Tauri **WebView2** host (`atomic-dream-engine`
debug exe + this worktree's backend sidecar via `ATOMIC_BACKEND_DIR` /
`ATOMIC_PYTHON` / `ATOMIC_DATA_DIR` / `ATOMIC_SIDECAR_TOKEN`, vite dev
frontend :1420, CDP :9227). This matches the prior acceptance precedent
(installed-app CDP, `cdp-n2f`).

**Environment anomaly (recorded, worked around):** on this machine the
desktop Edge 159 and Chrome media stacks are dead — every
`HTMLMediaElement` load (blob, data-URI, HTTP mp4/webm, MSE, audio)
stalls at NETWORK_LOADING/readyState 0 while `canPlayType` and
WebAudio decode still work. Cause undetermined (not a Windows N
edition; GPU process alive). WebView2's own runtime is unaffected and
is the shipping target anyway, so qualification ran there.

## CP1 — decoded-frame identity (14 checks)

Exact `requestVideoFrameCallback`-verified frame reads against
index-grid counter fixtures (each decoded frame displays its own index):

- in/out offset mapping: tl cf20 → src idx 30 (in=10), cf99 → 109,
  cf0 → 10 — exact, no ±1
- animated transform clip: cf5 → idx 15, cf29 → idx 39 read at the
  transform-shifted grid coordinates (forward matrix verified on real
  pixels, not just applied state)
- fractional source in 24fps timeline: 30000/1001 clip cf10 → idx 32,
  cf0 → idx 20
- occlusion: V2 marker video occludes V1 — canvas px `0,192,127`
- refused codec (mjpeg): placeholder drawn `32,36,48` — not silence,
  diagnostic surfaced in UI, state `degraded`
- boundaries: n=100 enters the anim clip (idx10); rapid request storm
  lands last request only (idx 26); stale revision rejects before paint
- rVFC verification stayed active the whole run — fidelity label never
  downgraded to "unverified frame mapping"

## CP2 — transport (20 checks)

- playback advances under the audio engine clock; measured wall-clock
  rate 1.000–1.001, max drift 5–6ms over ~2s (declared bound 150ms);
  audio-authority drift 0.000s
- pause freezes position; ±1..3 frame steps land exact decoded indices
- seek(30) moves playhead and paints src idx 40; parallel
  `seek(40/50/80)` coalesces to the last request only (canvas idx 90)
- `stop()` rewinds playhead and picture to 0; end-of-timeline → `ended`
  at program end (frame 288, audio occupancy dominates)
- 30000/1001 timeline: frame 30 → src idx 30 (1:1 rate); playback advances
- resource bound: ≤6 decoded sources held (pool cap)

## Defects found by qualification and fixed in this PR

1. **`transport.stop()`** never reset `baseS`/`lastFrame` — playhead
   stayed at 60 while the canvas painted 0. Fixed; unit test now asserts
   `positionS()===0` post-stop.
2. **rVFC registration order** — registering after `seeked` missed the
   only presentation a paused video makes; rVFC is now registered before
   the `currentTime` write. Detached `<video>` never composites (rVFC
   never fires) — sources park offscreen in DOM.
3. **Renderer deadlock under concurrent seeks** (fatal.txt): parallel
   `seek()`/`requestFrame()` calls raced `el.currentTime` writes + rVFC
   registrations + `eng.load()` storms and hard-blocked the WebView2
   renderer (twice, reproducibly). Fixed by serializing seeks
   (latest-wins pending coalescing in the transport) and serializing
   seeks per source element; post-fix runs pass 34/34 twice.
4. **Dead scrub wiring** — external `editFrame` scrubs (ruler clicks)
   never repainted the canvas; now drives `transport().seek`.
5. **Strict-build errors** — unused param/import, null-drawable guard,
   nonexistent `probe` field; `tsc -b` clean.
6. **`fetchAssetObjectUrl` blob re-typing** — the backend serves bytes
   as `application/octet-stream`; the ftyp box is sniffed and the blob
   re-typed so the media pipeline engages.

## Gate summary (G01–40, by category)

- Fidelity/labelling: states + fidelity labels honest at all times —
  degraded on refusal, unverified-mapping downgrade wired, schematic for
  audio-only. ✔
- Revision safety: every request binds {project, timeline, committed
  revision, generation}; stale revisions and superseded generations
  cannot paint. ✔
- Bounded resources: source pool capped (≤6), bounded audition window,
  bounded buffers; disposal releases elements/URLs. ✔
- Security: auth via `X-Atomic-Token` fetch → object URL; token never
  enters a media URL; no secrets in evidence. ✔
- Determinism/evidence: frame-exact identity asserts on real decoded
  pixels; failures preserved (`fatal.txt`); generated media gitignored,
  report committed. ✔
- Regression: 1060/68 green, `tsc -b` + vite build green. ✔

## Known limitations

- Image assets cannot occupy timeline clips (backend constraint,
  timeline.py) — V2 marker uses a solid-color mp4.
- Desktop-browser media stack on this machine is broken (above);
  WebView2 unaffected.
- Fidelity is "interactive — approximate": compositing is
  preview-quality; final export remains the independent authority.
