# AVEP-3-I2 — Professional Motion Path Editor

Visual editing of `spatialpath/v1` geometry + `spatialbind/v1` motion
bindings on the canonical I1 engine. **Editor only** — no spatial
rendering; committed *enabled* bindings still refuse honestly in
preview/export until AVEP-3-I5.

## Architecture

Every geometry edit produces a complete `spatialpath/v1` document and
commits through the existing governed boundary:
`preview(spatial.path.update)` → approval → `commit` with
`expected_path_revision` pinning (422 conflict → refresh + re-preview).
One commit per completed gesture — pointer drags mutate transient
component state only; the doc is written on release. Node modes
(corner/smooth/unified) are **presentation metadata** persisted in
`localStorage` per path/node — not authoritative state; converting a
mode rewrites handles deterministically and discloses geometry changes.

| Surface | Path |
|---|---|
| Canvas (pan/zoom/fit/grid, DPR, hit test, schematic marker) | `apps/desktop/src/features/workspace/anim/SpatialCanvas.tsx` |
| Editor host (tools, gestures, inspector, progress lane, templates) | `apps/desktop/src/features/workspace/anim/SpatialEditor.tsx` |
| Pure geometry (de Casteljau, arc-length, snapping, marquee, modes) | `apps/desktop/src/features/workspace/anim/pathGeom.ts` |
| `spatialtemplate/v1` recipes + user template store | `apps/desktop/src/features/workspace/anim/pathTemplates.ts` |
| Assistant grammar + plan builder | `apps/desktop/src/features/workspace/assistant/spatialAssist.ts` |
| Mount | `SpatialPanel.tsx` (Animation workspace) |
| Assistant wiring | `AssistantPanel.tsx`, `appStore.ts` (`spatialRequest`) |

## Editing model

- **Canvas**: composition-pixel space, aspect-locked fit, pan/zoom
  (wheel + drag + buttons), grid, axes, guides, live coordinate
  readouts; viewport state is presentation-only.
- **Topology**: draw open/closed paths; node insert via de Casteljau
  (shape-preserving), node delete / segment linear↔cubic conversion
  disclose non-preserving edits; stable node/segment ids.
- **Handles**: drag or numeric entry; corner/smooth/unified modes;
  independent when a handle is dragged off the smooth axis; zero-length
  tangents, cusps and closed seams handled deterministically.
- **Selection**: modifier toggle, marquee, multi-move preserving
  offsets; grid/node/axis snapping with visible feedback and
  configurable increments; keyboard nudge/delete/Escape.
- **Timing**: progress lane edits the binding's key channel through
  `spatial.update` ops (`progress.set/remove`, `mode`, `direction`,
  `clamp/wrap`, orientation, `orientation_offset_deg`) — parametric
  (raw) / distance modes, forward/reverse, hold/linear/ease/bezier
  interpolation all map to existing governed ops.
- **Templates**: built-in `spatialtemplate/v1` recipes (entrance/exit,
  curved entrance, arc, S-curve, orbit, directional sweep) + governed
  user capture/reuse (localStorage `spatialeditor/v1` presentation
  store; not project-authoritative).
- **Assistant**: bounded grammar (shape, direction/placement, duration,
  easing, progress mode, orientation, snapping) → typed multi-step
  plans (create → bind → configure) approved per step; ambiguous or
  unsupported intent refuses with an explanation. No external AI.

## Bounds and limits (all enforced)

| Limit | Value | Enforcer |
|---|---|---|
| Nodes / segments per path | 256 | `spatial.py` canonical parse |
| Paths per project | 256 | `spatial_store.py` |
| Serialized geometry | ≤ 128 KiB | canonical parse |
| Coordinate magnitude | ≤ 1e6 | canonical parse |
| Ops per binding batch | 64 (`BATCH_MAX_OPS`) | `spatial_store.py` |
| Gesture commits | 1 per completed gesture | editor host |
| New interaction tolerance | hit radius 6 px screen / 10 comp units snap default | `SpatialEditor` (declared, not relaxing any I1 tolerance) |

## Measured workloads (software-only, dev box — not a benchmark)

From `test_editor_workload_measurements` (see `backend/tests/
test_avep3_i2_editor_shapes.py`): parse+validate 256-node doc
**1.2 ms**; governed full-doc update **14.4 ms/commit** (12 commits);
64-op binding batch **29 ms**; `eval_binding` **0.085 ms/sample**
(1,024 samples over a 64-key channel). No sustained multi-clip or
hardware-accelerated claim (I1-L03 retained).

## Tests

- Frontend: `pathGeom.test.ts`, `pathTemplates.test.ts`,
  `spatialAssist.test.ts`, `SpatialCanvas.test.tsx`,
  `SpatialEditor.test.tsx` — coordinate mapping, hit testing, drawing,
  topology, modes, snapping, marquee, timing ops, templates, grammar,
  governed-commit shape. happy-dom + mocked bridge — DOM simulation,
  not real-browser evidence (disclosed per §7/J).
- Backend: `test_avep3_i2_editor_shapes.py` — editor-emitted geometry
  docs + batches through the real UCC path, revision conflicts,
  session undo/redo, lifecycle, measurement.

## Deferred / not implemented

Actual spatial preview/render/export (I5), virtual camera (I3),
camera-follow (I4), P-4 background rendering. Disabled bindings remain
fully inert; original-media export authority unchanged.
