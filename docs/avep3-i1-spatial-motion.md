# AVEP-3-I1 — Canonical Spatial Motion Engine

Versioned two-dimensional path geometry + per-clip motion bindings.
**Canonical evaluation is delivered; spatial rendering is not** — the
graphical path editor is AVEP-3-I2, actual preview/render/export
integration is AVEP-3-I5. Committed *enabled* bindings refuse honestly
in preview and final export; disabled bindings are fully inert.

## Contracts (`backend/app/domain/spatial.py`)

- `spatialpath/v1` (`SpatialPathDoc`) — reusable project-scoped path:
  2–256 named nodes, 1–256 segments (`linear` | `cubic` with explicit
  control points), open or closed, stable path/node/segment/binding
  identities, serialized geometry ≤ 128 KiB, coordinate magnitude
  ≤ 1e6, ≤ 256 paths per project. Malformed geometry, non-finite
  values, bad identities and unsupported versions refuse.
- `spatialbind/v1` — per-clip binding (unique `clip_id`): path ref,
  enabled flag, progress mode (`parametric` | `distance`), direction
  (`forward` | `reverse`), orientation (`none` | `tangent` +
  `orientation_offset_deg`), and a temporal progress channel on
  [0,1] reusing the canonical animation keyframe/interp machinery
  (hold / linear / ease_in_out / bezier) — carried against the
  `opacity` [0,1] bounds spec. `path_progress` is deliberately **not**
  an `animation.PARAMS` member; the transform parameter set is frozen.

## Declared mathematics (§7)

1. **Coordinates**: path node/control points are composition-canvas
   pixels (the fitted-clip space). Reference origin = path point at
   progress 0 in the binding's own mode/direction; displacement
   Δ(u) = P(u) − P(u_ref) — an enabled binding at progress 0 is an
   identity contribution.
2. **Parameterization**: segment i runs node[i] → node[(i+1) mod n],
   t ∈ [0,1]. Parametric maps u → u·N_SEG; distance maps u → u·L via
   arc-length inversion. Reverse substitutes p' = 1 − p.
3. **Arc length**: adaptive Simpson quadrature of |B'(t)| (closed
   form for linear), Richardson error control.
4. **Convergence**: ARC_ABS_TOL = ARC_REL_TOL = 1e-9, max adaptive
   depth 24; inversion abs tol 1e-9 on arc residual, ≤ 64
   Newton–bisection bracket-clamped iterations; TANGENT_EPS = 1e-9.
   Canonical parity targets: abs 1e-6 / rel 1e-9. Failure raises
   `SpatialError` — no silent substitution.
5. **Tangent/orientation**: atan2(dy, dx) deg of the derivative;
   fallback chain = segment chord → first non-degenerate chord → 0°;
   reverse adds 180°; offset applied last.
6. **Boundaries**: open clamps at u=0/u=1; closed includes the
   closing segment and u=1 ≡ u=0 seam; zero-length segments evaluate
   to their node position.
7. **Composition**: Δ added to resolved `pos_x`/`pos_y`, orientation
   delta to `rotation_deg`, **before** the canonical affine assembly
   `T(pos+anchor)·R·S·T(−anchor)` — anchor, negative-scale reflection
   and neutral equivalence preserved.
8. **Time domains**: progress channel owns `clip_local` or
   `source_content`; `composition`/`normalized` are
   representation-reserved (static only). Same `origin_tl_frames` /
   rational-FPS rules as animation channels; non-integral source
   mappings refuse rather than invent frames.
9. **Persistence**: `spatial_paths` (geometry doc + own revision),
   `spatial_bindings` (per-clip, unique) — migration `0034_i1`
   descending from `0033_p3`; bindings ride timeline snapshot/undo
   and clip trim/split/move/duplicate/delete like animation channels;
   clip duplication **shares** the path row; path duplication copies
   geometry with a new identity.
10. **Admission**: committed enabled bindings → refused preview op +
    export refusal (I5 scope). Pending proposals never touch committed
    state; the pre-spatial result is never silently rendered.

## Governed commands

`spatial.path.create | .update | .duplicate | .delete`,
`timeline.spatial.bind | .unbind | .set_enabled | .progress |
.orientation` — standard UCC preview → approval → commit, typed
`resolved_spatial` intent, `expected_timeline` revision pin (stale →
422), ownership validation, idempotency, audit, transactional commit.
Batches bounded at 64 spatial ops. No direct UI mutation bypasses UCC.

## Lifecycle / backup

Timeline undo/redo, trim/split/move, clip + project duplication, and
deletion cascade integrate bindings; project duplication remaps
path/binding identities. Backup format **v10** (additive: spatial
tables in `ENTITY_TABLES` with generic id remapping); v9 restores
import cleanly (no spatial data → none restored); downgrade refuses
honestly.

## Surfaces

`SpatialPanel` (Animation workspace): governed bind/unbind/enable/
progress/orientation controls + `SpatialBadge` honest-status chip in
Animation, Professional (ClipInspector) and Guided Edit clip rows.
Committed enabled bindings mark preview `refused`; export refuses
("spatial motion rendering is AVEP-3-I5 scope").

## Conformance & limits

Shared vectors `backend/tests/data/spatial_conformance_vectors.json`
(116 cases / 8 paths — independent analytic reference, generator
`backend/tests/fixtures/gen_spatial_vectors.py`) qualify both
evaluators: `backend/tests/test_avep3_i1_spatial.py` (26) and
`apps/desktop/.../spatialEval.test.ts`. Enforced bounds are the §6-I
limits above; per-call work is bounded by the arc depth/iteration
limits. Measured workloads (this host, software): distance-mode
`eval_binding` ≈ 1.5 ms/eval on a 101-segment path (Newton–bisection;
the pre-hybrid bisection was ~8 ms/eval); 4,096 distance evaluations
≈ 3.4 s; max conformance errors — length 1.94e-9, point 1.12e-9,
tangent 1.36e-11, binding 3.13e-10.

## Outstanding promotion records (work package J)

Create-only publications memorializing already effective promotions —
no new promotion performed: `governance-evidence/avep2-i5-baseline/`,
`avep-p1-i12-baseline/`, `avep-p1-p3-baseline/baseline-promotion.json`.

## Limitations

No spatial rendering/preview of motion (refuses honestly); 2D only —
no perspective/physics; editor UI is minimal governed controls (I2 is
the graphical editor); software measurements on one host — no
real-time/4K claims.
