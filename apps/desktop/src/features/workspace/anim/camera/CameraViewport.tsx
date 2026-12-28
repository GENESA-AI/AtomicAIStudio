/** AVEP-3-I3 (E/G09) — interactive camera framing viewport.
 *
 * A SCHEMATIC comp-space canvas: it draws the composition bounds, the
 * camera's framed rect (the inverse-affine corners), rule-of-thirds
 * and center guides, and the look-at/pivot markers. It is never
 * labelled rendered output — live preview draws without applying a
 * committed enabled camera; the FFmpeg export renders it.
 *
 * Gestures (governed — nothing mutates the camera row directly):
 *   drag          pan the look-at (cx, cy in comp units)
 *   wheel         zoom in/out
 *   rotate handle rotation_deg about the pivot
 * The gesture delta is computed against a local preview; on pointer-
 * up the resolved values commit as ONE camera.ops batch — cam.static
 * for unkeyed params, key.set at the playhead frame for keyed params —
 * pinned by expected_camera_revision so a stale view refuses honestly.
 * Escape cancels; pointer capture keeps the gesture on the surface.
 */

import { useMemo, useRef, useState } from "react";
import type { CameraRow } from "../../../../api/types";
import type { CameraOp } from "../cameraBridge";
import type { CameraParam } from "../cameraBridge";
import {
  CAMERA_PARAMS, evalCamera, frameCorners, isNeutral, lookAt,
  NEUTRAL_PARAMS,
} from "../cameraEval";
import type { SpatialPathDoc } from "../spatialEval";

const VW = 460, VH = 300;

type Vec = Record<CameraParam, number>;

const PARAM_LABEL: Record<CameraParam, string> = {
  cx: "cx", cy: "cy", zoom: "zoom", rotation_deg: "rotation",
  anchor_x: "anchor x", anchor_y: "anchor y",
};

export function CameraViewport({ camera, compW, compH, frame, pathDoc,
                                 busy, onCommit, onIssue }: {
  camera: CameraRow;
  compW: number; compH: number;
  /** shot-local channel frame the evaluation/gesture targets. */
  frame: number;
  pathDoc?: SpatialPathDoc | null;
  busy: boolean;
  onCommit: (ops: CameraOp[]) => Promise<void>;
  onIssue: (msg: string) => void;
}) {
  const spec = camera.spec;
  const evaluated = useMemo(() => {
    try { return evalCamera(spec, frame, pathDoc ?? null); }
    catch (e) {
      onIssue(e instanceof Error ? e.message : String(e));
      return { params: { ...NEUTRAL_PARAMS }, path: null };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spec, frame, pathDoc]);
  const [gesture, setGesture] = useState<Partial<Vec> | null>(null);
  /** The displayed params: evaluated state overlaid by the in-flight
   * gesture delta (the gesture never touches committed state). */
  const params: Vec = useMemo(() => {
    const p = { ...evaluated.params } as Vec;
    if (gesture) Object.assign(p, gesture);
    return p;
  }, [evaluated, gesture]);

  /** comp→svg mapping: comp centered, 1.35× margin so out-of-comp
   * framing stays visible. */
  const scale = Math.min(VW / (compW * 1.35), VH / (compH * 1.35));
  const ox = VW / 2 - (compW / 2) * scale;
  const oy = VH / 2 - (compH / 2) * scale;
  const toSvg = (x: number, y: number): [number, number] =>
    [ox + x * scale, oy + y * scale];
  const toComp = (x: number, y: number): [number, number] =>
    [(x - ox) / scale, (y - oy) / scale];

  const svgRef = useRef<SVGSVGElement>(null);
  const wheelBase = useRef<Vec | null>(null);
  const wheelTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const drag = useRef<{
    kind: "pan" | "rotate" | "zoom";
    start: [number, number];
    base: Vec;
    captured: boolean;
  } | null>(null);

  const svgPt = (e: React.PointerEvent): [number, number] => {
    const r = svgRef.current!.getBoundingClientRect();
    return [(e.clientX - r.left) * VW / r.width,
            (e.clientY - r.top) * VH / r.height];
  };

  /** Gesture end → governed ops. Keyed params get key.set at the
   * playhead; unkeyed params get cam.static. */
  const finish = (final: Vec, changed: CameraParam[]) => {
    setGesture(null);
    drag.current = null;
    if (!changed.length) return;
    const ops: CameraOp[] = [];
    for (const p of changed) {
      const keyed = (spec.channels[p]?.keys?.length ?? 0) > 0;
      ops.push(keyed
        ? { op: "key.set", param: p, frame, value: final[p] }
        : { op: "cam.static", param: p, value: final[p] });
    }
    void onCommit(ops);
  };

  const onPointerDown = (e: React.PointerEvent, kind: "pan" | "rotate"
                       | "zoom") => {
    if (busy) return;
    /* jsdom lacks pointer capture — guarded so tests exercise the
     * same code path the real WebView2 runs. */
    try { e.currentTarget.setPointerCapture(e.pointerId); }
    catch { /* capture unavailable — the gesture still tracks */ }
    drag.current = { kind, start: svgPt(e), base: { ...params },
                     captured: true };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const [sx, sy] = svgPt(e);
    const dx = (sx - d.start[0]) / scale, dy = (sy - d.start[1]) / scale;
    if (d.kind === "pan") {
      setGesture({ cx: d.base.cx + dx, cy: d.base.cy + dy });
    } else if (d.kind === "zoom") {
      /* vertical drag zooms (up = in); factor kept inside bounds. */
      const z = d.base.zoom * Math.exp(-dy / Math.max(1, compH) * 1.5);
      const [, lo, hi] = CAMERA_PARAMS.zoom;
      setGesture({ zoom: Math.min(hi, Math.max(lo, z)) });
    } else {
      const [lx, ly] = lookAt(d.base, compW, compH);
      const [s0x, s0y] = toComp(d.start[0], d.start[1]);
      const [cx, cy] = toComp(sx, sy);
      const a0 = Math.atan2(s0y - ly, s0x - lx);
      const a1 = Math.atan2(cy - ly, cx - lx);
      const deg = d.base.rotation_deg + (a1 - a0) * 180 / Math.PI;
      const [, lo, hi] = CAMERA_PARAMS.rotation_deg;
      setGesture({ rotation_deg: Math.min(hi, Math.max(lo, deg)) });
    }
  };
  const onPointerUp = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    try { e.currentTarget.releasePointerCapture(e.pointerId); }
    catch { /* capture unavailable */ }
    const changed = (Object.keys(gesture ?? {}) as CameraParam[])
      .filter((p) => gesture![p] !== d.base[p]);
    finish({ ...d.base, ...(gesture ?? {}) }, changed);
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape" && drag.current) {
      drag.current = null; setGesture(null);
      onIssue("camera gesture cancelled — nothing committed");
    }
  };

  const corners = frameCorners(params, compW, compH);
  const poly = corners.map(([x, y]) => toSvg(x, y).join(",")).join(" ");
  /* rule-of-thirds + center guides inside the framed rect — the
   * polygon's edges linearly interpolate (the frame is a rotated
   * rect, so thirds are exact edge lerps). */
  const lerp = (a: [number, number], b: [number, number], t: number)
    : [number, number] => [a[0] + (b[0] - a[0]) * t,
                           a[1] + (b[1] - a[1]) * t];
  const [tl, tr, br, bl] = corners;
  const thirds: [[number, number], [number, number]][] = [1 / 3, 2 / 3]
    .flatMap((t): [[number, number], [number, number]][] => [
      [lerp(tl, tr, t), lerp(bl, br, t)],
      [lerp(tl, bl, t), lerp(tr, br, t)],
    ]);
  const [lx, ly] = lookAt(params, compW, compH);
  const pivot: [number, number] =
    [lx + params.anchor_x, ly + params.anchor_y];
  const [lsx, lsy] = toSvg(lx, ly);
  const [psx, psy] = toSvg(pivot[0], pivot[1]);
  /* rotation handle: above the frame's top edge (screen-up rotated by
   * the frame's roll about the pivot), at a fixed screen distance. */
  const th = params.rotation_deg * Math.PI / 180;
  const hx = lsx + Math.sin(th) * 34, hy = lsy - Math.cos(th) * 34;
  const neutral = isNeutral(params);

  return (
    <div data-testid="camera-viewport"
      className="rounded border border-line bg-panel p-1.5">
      <svg ref={svgRef} viewBox={`0 0 ${VW} ${VH}`} tabIndex={0}
        role="application" aria-label="Camera framing viewport — drag pans the look-at, wheel or vertical-drag zooms, the handle rotates"
        onPointerDown={(e) => onPointerDown(e, "pan")}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onKeyDown={onKeyDown}
        onWheel={(e) => {
          if (busy) return;
          /* accumulate into a local gesture; commit once after the
           * wheel settles — one governed ops batch, not a commit per
           * tick. */
          const base = wheelBase.current ?? { ...params };
          wheelBase.current = base;
          const z = base.zoom * Math.exp(-e.deltaY * 0.0012);
          const [, lo, hi] = CAMERA_PARAMS.zoom;
          const zoom = Math.min(hi, Math.max(lo, z));
          base.zoom = zoom;
          setGesture({ zoom });
          if (wheelTimer.current) clearTimeout(wheelTimer.current);
          wheelTimer.current = setTimeout(() => {
            wheelTimer.current = null;
            const wb = wheelBase.current;
            wheelBase.current = null;
            setGesture(null);
            if (wb && wb.zoom !== params.zoom) {
              const keyed =
                (spec.channels.zoom?.keys?.length ?? 0) > 0;
              void onCommit([keyed
                ? { op: "key.set", param: "zoom", frame,
                    value: wb.zoom }
                : { op: "cam.static", param: "zoom",
                    value: wb.zoom }]);
            }
          }, 350);
        }}
        className="block w-full cursor-grab touch-none select-none
          rounded bg-ink/30">
        {/* composition bounds */}
        <rect x={ox} y={oy} width={compW * scale} height={compH * scale}
          fill="none" stroke="#4b5563" strokeDasharray="4 3"
          strokeWidth={1} data-testid="camera-comp-bounds" />
        {/* the framed rect — the comp region the camera sees */}
        <polygon points={poly} fill={camera.enabled
          ? "rgba(45,212,191,0.08)" : "rgba(107,114,128,0.08)"}
          stroke={camera.enabled ? "#2dd4bf" : "#6b7280"}
          strokeWidth={gesture ? 2 : 1.25}
          data-testid="camera-frame-rect" />
        {thirds.map(([a, b], i) => {
          const [x1, y1] = toSvg(a[0], a[1]);
          const [x2, y2] = toSvg(b[0], b[1]);
          return <line key={i} x1={x1} y1={y1} x2={x2} y2={y2}
            stroke="#2dd4bf" strokeOpacity={0.28} strokeWidth={0.6} />;
        })}
        {/* center cross inside the frame */}
        <line x1={toSvg((tl[0] + tr[0]) / 2, (tl[1] + tr[1]) / 2)[0]}
          y1={toSvg((tl[0] + tr[0]) / 2, (tl[1] + tr[1]) / 2)[1]}
          x2={toSvg((bl[0] + br[0]) / 2, (bl[1] + br[1]) / 2)[0]}
          y2={toSvg((bl[0] + br[0]) / 2, (bl[1] + br[1]) / 2)[1]}
          stroke="#2dd4bf" strokeOpacity={0.4} strokeDasharray="3 3"
          strokeWidth={0.7} />
        {/* look-at + pivot markers */}
        <circle cx={lsx} cy={lsy} r={4}
          fill="#2dd4bf" data-testid="camera-lookat" />
        <text x={lsx + 7} y={lsy - 5} fill="#9ca3af" fontSize={9}>
          look-at
        </text>
        {(params.anchor_x !== 0 || params.anchor_y !== 0) && (
          <>
            <line x1={lsx} y1={lsy} x2={psx} y2={psy}
              stroke="#f59e0b" strokeDasharray="2 2" strokeWidth={0.8} />
            <circle cx={psx} cy={psy} r={3.5} fill="none"
              stroke="#f59e0b" strokeWidth={1.2}
              data-testid="camera-pivot" />
          </>
        )}
        {/* rotation handle */}
        <line x1={lsx} y1={lsy} x2={hx} y2={hy}
          stroke="#f59e0b" strokeWidth={0.8} strokeOpacity={0.7} />
        <circle cx={hx} cy={hy} r={6} fill="#f59e0b" fillOpacity={0.85}
          cursor="grab" data-testid="camera-rotate-handle"
          onPointerDown={(e) => { e.stopPropagation();
                                  onPointerDown(e, "rotate"); }} />
        {/* zoom handle — right of the look-at */}
        <rect x={lsx + 26} y={lsy - 5} width={10} height={10} rx={2}
          fill="#2dd4bf" fillOpacity={0.75} cursor="ns-resize"
          data-testid="camera-zoom-handle"
          onPointerDown={(e) => { e.stopPropagation();
                                  onPointerDown(e, "zoom"); }} />
        <text x={lsx + 40} y={lsy + 3} fill="#9ca3af" fontSize={9}>
          zoom
        </text>
      </svg>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5
        px-1 text-[10px] text-faint" data-testid="camera-eval-readout">
        {(Object.keys(CAMERA_PARAMS) as CameraParam[]).map((p) => (
          <span key={p} className="font-mono"
            title={`${PARAM_LABEL[p]} — evaluated at channel frame ${frame}`}>
            {PARAM_LABEL[p]} {Math.round(params[p] * 1000) / 1000}
          </span>
        ))}
        <span className="ml-auto">
          {gesture ? "gesture — release to commit"
            : neutral ? "neutral (identity)" : "framed"}
          {" · schematic — not rendered output"}
        </span>
      </div>
      {evaluated.path && (
        <p className="px-1 text-[10px] text-teal"
          data-testid="camera-path-readout">
          path u={Math.round(evaluated.path.progress * 1000) / 1000}
          {" → "}dx {Math.round(evaluated.path.dx * 100) / 100},
          {" "}dy {Math.round(evaluated.path.dy * 100) / 100}
          {evaluated.path.tangent_deg != null &&
            ` · tangent ${Math.round(evaluated.path.tangent_deg * 10) / 10}°`}
        </p>
      )}
    </div>
  );
}
