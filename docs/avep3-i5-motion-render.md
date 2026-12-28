# AVEP-3-I5 — Motion/Camera Render Path

Canonical `i5render/v1` export rendering: committed **spatial
motion** (I1 `spatialbind/v1`), **virtual cameras** (I3
`cameraspec/v1`) and **camera-follow** (I4 `camerafollow/v1`) now
render through the FFmpeg composite path — no longer honest refusals.
Direct and staged exports evaluate the SAME committed document; a
timeline with no enabled state renders byte-identical legacy output.

## Composition order

Per rendered output frame `n` (timeline frame `tl = origin + n`):

1. **Source decode + fit** — the clip's trimmed source range is
   scaled/padded onto the transparent canvas cell (existing
   fit/pad/setsar/fps chain, unchanged).
2. **Clip transform** — `anim_render` per-frame `geq` affine:
   animation channels (I6) plus the **spatial delta table** — the
   binding's evaluated (dx, dy, dθ) at each rendered clip-local frame
   folds additively into the `pos_x`/`pos_y`/`rotation_deg` leaves.
   Same canonical evaluator (`eval_binding`) as interactive preview.
3. **Overlay placement** — composed cells overlay onto the program
   canvas with `enable='gte(n,start)*lt(n,end)'` (existing).
4. **Virtual camera pass** — one post-composite `geq` remap of the
   fully overlaid frame through the **inverse of the evaluated
   camera matrix** at absolute `tl` (`motion_render.camera_chain`).
   Per-frame coefficient tables key on ABSOLUTE timeline frames —
   staged windows slice the same program with no segment-local reset.
   Camera-follow composes inside the camera evaluation
   (`eval_follow` at plan time; `unavailable` → authored passthrough,
   `refused` → plan-time failure).

All camera/follow/path evaluation happens once at plan time
(`program_camera`) — the render consumes immutable per-frame
coefficient tables, identical between direct and staged paths.

## Capability matrix

| State at export | Behavior |
|---|---|
| Animation channels (I6) | Rendered — pre-existing |
| Enabled spatial binding + pinned path geometry | Rendered (delta tables) |
| Enabled camera (timeline or shot assignment) | Rendered (post-composite affine) |
| Enabled camera-follow | Rendered (composed inside camera eval) |
| Spatial + camera + follow together | Rendered — deltas compose |
| Disabled/absent motion state | Neutral — byte-identical legacy |
| Enabled binding, path ref dangling | **Inert** (store rule: doc absent → no delta) |
| Enabled binding, geometry malformed/unpinned | **Plan fails** (mirrors store `_path_row` fail-closed) |
| Follow `refused` at plan time | **Plan fails** honestly |
| Follow `unavailable` (target not resolvable) | Authored fallback — spec-governed |
| `scale_x`/`scale_y` evaluates to 0 | **Refused** (collapsed transform) |
| Evaluated output frames > `ANIM_EVAL_FRAMES` | **Refused** (work bound) |
| `ade-edl/1` doc carrying enabled state | **Refused** — v1 cannot express it |
| Camera program > `CAMERA_EXPR_BUDGET` per stage | Staged into ≤ `CAMERA_STAGE_MAX_FRAMES` windows |

## Resource bounds (all enforced)

| Bound | Value | Enforcer |
|---|---|---|
| `ANIM_EVAL_FRAMES` (anim + spatial×3 leaves) | 8,192 evaluated frames/clip | `anim_render.check_clip_renderable` |
| `EXPR_BUDGET` per ffmpeg expression | 512 KiB | `anim_render` / `camera_chain` |
| `CAMERA_STAGE_MAX_FRAMES` | 2,184 tl frames/stage | `motion_render` |
| `RENDER_CAMERA_WORK_MAX` aggregate eval | 4,194,304 | `motion_render.program_camera` |
| Spatial leaf contribution | span × 3 params | `check_clip_renderable` |

## EDL pinning (immutable authority)

`edl_json_v2` carries the complete render authority: per-clip
`animation`, `spatial` (binding + resolved mode), resolved `camera`
assignment state, top-level `paths` (pinned geometry for every
referenced path) and `camera_timeline` (the resolved timeline-scope
fallback for gap frames). The job renders exactly what was committed
— no store lookups at render time.

## Frontend mirror

`timelineMath.ts` mirrors the routing (`exportEligibility` refuses
v1 only, routes committed enabled state to composite — identical to
`_export_edl`), the shared `ANIM_EVAL_FRAMES` bound including the
×3 spatial leaf contribution, and `exportMode` reports
animated/spatial/camera contributions honestly in the export badge
and panel copy.

## Preview limitations (explicitly out of I5 scope)

- The **live preview compositor** does not render spatial/camera/
  follow state — an enabled binding draws the explicit refused
  placeholder in preview, never a silent pre-spatial frame. The
  FFmpeg export renders it; preview-side motion composition remains
  a deferred track.
- Rendering is **honest 2D** — affine plane transform + zoom/
  rotation. No true 3D, no perspective, no visual tracking (Wave 4),
  no procedural animation (Wave 5).

## Evidence

- `backend/tests/test_avep3_i5_render.py` — 22 tests: resolver
  precedence (shot > timeline > gap fallback), program evaluation
  (camera, follow compose/refuse/passthrough), `camera_chain`
  emission (identity → `None` → byte-identical), staged absolute
  keying, admission bounds, and real-ffmpeg E2E renders including a
  60 s / 30 fps / 1,800-frame multi-segment program and
  staged-vs-direct parity.
- Reconciled admission tests in `test_avep3_i1_spatial.py`,
  `test_avep3_i3_camera.py`, `test_avep3_i4_camera_follow.py`.
- WebView2 `scripts/cdp-i5-acceptance.cjs` — real-input export
  workflow qualification on the live desktop host.
