/** AVEP-3-I4 — composition-space follow overlay.
 *
 * A SCHEMATIC comp-space canvas drawn from the deterministic
 * follow-eval result: the composed frame rect, target anchor points
 * and bounds, the framing anchor + dead zone, the pursuit look-at,
 * the authored camera center and the path-constraint trajectory.
 * It is authoring evaluation — never rendered output; an enabled
 * follow on an enabled camera renders in export while preview draws
 * without applying it.
 *
 * Gesture (governed — nothing mutates the follow row directly):
 *   drag the framing anchor   → ONE fol.anchor op on pointer-up,
 *                               pinned by expected_follow_revision.
 * The anchor maps through the composed camera matrix: u = mx/compW,
 * v = my/compH, clamped to [0,1]. Escape cancels.
 */

import { useMemo, useRef, useState } from "react";
import type {
  CameraRow, CameraFollowSpec, FollowEvalResult,
} from "../../../../api/types";
import type { FollowOp } from "../followBridge";
import {
  applyMatrix, cameraMatrix, evalCamera, frameCorners, invertMatrix,
  lookAt, NEUTRAL_PARAMS,
} from "../cameraEval";
import { pointAt, type SpatialPathDoc } from "../spatialEval";

const VW = 460, VH = 300;
const PATH_SAMPLES = 96;

export function FollowViewport({ camera, spec, evaluated, channelFrame,
                                  pathDoc, camPathDoc, compW, compH,
                                  busy, onCommit, onIssue }: {
  camera: CameraRow;
  spec: CameraFollowSpec;
  /** The backend-authoritative eval at the playhead (null = not
   * resolved at this frame). */
  evaluated: FollowEvalResult | null;
  /** resolution.channel_frame — the camera channel-domain frame. */
  channelFrame: number;
  /** The follow's path-constraint document (spec.path.path_id). */
  pathDoc?: SpatialPathDoc | null;
  /** The camera's authored motion-path document. */
  camPathDoc?: SpatialPathDoc | null;
  compW: number; compH: number;
  busy: boolean;
  onCommit: (ops: FollowOp[]) => Promise<void>;
  onIssue: (msg: string) => void;
}) {
  /* The composed camera params: the follow result's params when
   * resolved, else the authored camera alone (unavailable/refused
   * leave the authored state untouched). */
  const authored = useMemo(() => {
    try {
      return evalCamera(camera.spec, channelFrame, camPathDoc ?? null)
        .params;
    } catch { return { ...NEUTRAL_PARAMS }; }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [camera.spec, channelFrame, camPathDoc]);
  const params = evaluated?.status === "resolved" && evaluated.params
    ? evaluated.params : authored;

  const scale = Math.min(VW / (compW * 1.35), VH / (compH * 1.35));
  const ox = VW / 2 - (compW / 2) * scale;
  const oy = VH / 2 - (compH / 2) * scale;
  const toSvg = (x: number, y: number): [number, number] =>
    [ox + x * scale, oy + y * scale];
  const toComp = (x: number, y: number): [number, number] =>
    [(x - ox) / scale, (y - oy) / scale];

  const svgRef = useRef<SVGSVGElement>(null);
  const drag = useRef(false);
  const [anchorGesture, setAnchorGesture] =
    useState<[number, number] | null>(null);
  const svgPt = (e: React.PointerEvent): [number, number] => {
    const r = svgRef.current!.getBoundingClientRect();
    return [(e.clientX - r.left) * VW / r.width,
            (e.clientY - r.top) * VH / r.height];
  };

  /* frame→comp and comp→frame for the current composed params. */
  const M = useMemo(() => cameraMatrix(params, compW, compH),
                    [params, compW, compH]);
  const Minv = useMemo(() => invertMatrix(M), [M]);
  /** Comp-space point where framing anchor (u,v) sits. */
  const anchorComp = (u: number, v: number): [number, number] =>
    applyMatrix(Minv, u * compW, v * compH);
  const uvOf = (compX: number, compY: number): [number, number] => {
    const [fx, fy] = applyMatrix(M, compX, compY);
    return [Math.min(1, Math.max(0, fx / compW)),
            Math.min(1, Math.max(0, fy / compH))];
  };

  const uv = anchorGesture
    ?? [spec.anchor.u, spec.anchor.v] as [number, number];

  const onAnchorDown = (e: React.PointerEvent) => {
    if (busy) return;
    e.stopPropagation();
    try { e.currentTarget.setPointerCapture(e.pointerId); }
    catch { /* jsdom lacks capture — the gesture still tracks */ }
    drag.current = true;
  };
  const onAnchorMove = (e: React.PointerEvent) => {
    if (!drag.current) return;
    const [sx, sy] = svgPt(e);
    const [cx, cy] = toComp(sx, sy);
    setAnchorGesture(uvOf(cx, cy));
  };
  const onAnchorUp = (e: React.PointerEvent) => {
    if (!drag.current) return;
    drag.current = false;
    try { e.currentTarget.releasePointerCapture(e.pointerId); }
    catch { /* capture unavailable */ }
    const final = anchorGesture;
    setAnchorGesture(null);
    if (!final) return;
    if (Math.abs(final[0] - spec.anchor.u) < 1e-9 &&
        Math.abs(final[1] - spec.anchor.v) < 1e-9) return;
    void onCommit([{ op: "fol.anchor", u: final[0], v: final[1] }]);
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape" && drag.current) {
      drag.current = false; setAnchorGesture(null);
      onIssue("anchor drag cancelled — nothing committed");
    }
  };

  const corners = frameCorners(params, compW, compH);
  const poly = corners.map(([x, y]) => toSvg(x, y).join(",")).join(" ");
  const [alx, aly] = toSvg(anchorComp(uv[0], uv[1])[0],
                           anchorComp(uv[0], uv[1])[1]);
  /* dead zone: comp-space box of dz fractions centered on the anchor. */
  const dz = spec.dead_zone;
  const dzRect = (dz.w > 0 || dz.h > 0) ? {
    x: anchorComp(uv[0], uv[1])[0] - dz.w * compW / 2,
    y: anchorComp(uv[0], uv[1])[1] - dz.h * compH / 2,
    w: dz.w * compW, h: dz.h * compH,
  } : null;

  /* authored camera center (gray) vs composed look-at (teal). */
  const [clx, cly] = toSvg(...lookAt(authored, compW, compH));
  const pursuit = evaluated?.look_at ?? null;
  const [plx, ply] = pursuit ? toSvg(pursuit[0], pursuit[1])
    : [null, null];

  /* path-constraint polyline (parametric samples). */
  const pathPts = useMemo(() => {
    if (!pathDoc) return null;
    try {
      return Array.from({ length: PATH_SAMPLES + 1 }, (_, i) =>
        toSvg(...pointAt(pathDoc, i / PATH_SAMPLES,
                         "parametric")).join(",")).join(" ");
    } catch { return null; }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathDoc, compW, compH]);

  const targetDots = evaluated?.targets ?? [];

  return (
    <div data-testid="follow-viewport"
      className="rounded border border-line bg-panel p-1.5">
      <svg ref={svgRef} viewBox={`0 0 ${VW} ${VH}`} tabIndex={0}
        role="application"
        aria-label="Camera follow overlay — drag the framing-anchor diamond to reposition where the target sits in frame"
        onKeyDown={onKeyDown}
        className="block w-full select-none rounded bg-ink/30">
        {/* composition bounds */}
        <rect x={ox} y={oy} width={compW * scale} height={compH * scale}
          fill="none" stroke="#4b5563" strokeDasharray="4 3"
          strokeWidth={1} data-testid="follow-comp-bounds" />
        {/* path-constraint trajectory */}
        {pathPts && (
          <polyline points={pathPts} fill="none" stroke="#a78bfa"
            strokeWidth={1} strokeDasharray="3 2" strokeOpacity={0.7}
            data-testid="follow-path-track" />
        )}
        {/* the composed frame rect */}
        <polygon points={poly}
          fill={evaluated?.status === "resolved"
            ? "rgba(45,212,191,0.07)" : "rgba(107,114,128,0.07)"}
          stroke={evaluated?.status === "resolved" ? "#2dd4bf" : "#6b7280"}
          strokeWidth={anchorGesture ? 2 : 1.25}
          data-testid="follow-frame-rect" />
        {/* dead-zone box around the framing anchor */}
        {dzRect && (
          <rect x={ox + dzRect.x * scale} y={oy + dzRect.y * scale}
            width={dzRect.w * scale} height={dzRect.h * scale}
            fill="none" stroke="#f59e0b" strokeDasharray="5 3"
            strokeWidth={1} strokeOpacity={0.8}
            data-testid="follow-deadzone" />
        )}
        {/* resolved target anchor points + bounds */}
        {targetDots.map((t) => (
          <g key={t.clip_id} data-testid="follow-target">
            {t.bounds && (
              <rect x={ox + t.bounds[0] * scale}
                y={oy + t.bounds[1] * scale}
                width={(t.bounds[2] - t.bounds[0]) * scale}
                height={(t.bounds[3] - t.bounds[1]) * scale}
                fill="none" stroke="#60a5fa" strokeOpacity={0.45}
                strokeDasharray="3 3" strokeWidth={0.8} />
            )}
            {t.available && t.x != null && t.y != null && (
              <>
                <circle cx={ox + t.x * scale} cy={oy + t.y * scale}
                  r={3.5} fill="#60a5fa" />
                <text x={ox + t.x * scale + 6} y={oy + t.y * scale - 4}
                  fill="#93c5fd" fontSize={8}>
                  {t.clip_id.slice(-6)}·{t.anchor}
                  {t.weight !== 1 ? `·w${t.weight}` : ""}
                </text>
              </>
            )}
            {!t.available && (
              <text x={8} y={14 + 10 * targetDots.indexOf(t)}
                fill="#f59e0b" fontSize={8}
                data-testid="follow-target-unavail">
                {t.clip_id.slice(-6)}: {t.reason}
              </text>
            )}
          </g>
        ))}
        {/* authored camera center vs pursuit look-at */}
        <circle cx={clx} cy={cly} r={3.5} fill="none"
          stroke="#9ca3af" strokeWidth={1.2}
          data-testid="follow-camera-center" />
        {plx != null && ply != null && (
          <>
            <line x1={clx} y1={cly} x2={plx} y2={ply}
              stroke="#2dd4bf" strokeDasharray="2 2"
              strokeWidth={0.8} strokeOpacity={0.7} />
            <circle cx={plx} cy={ply} r={4} fill="#2dd4bf"
              data-testid="follow-lookat" />
            <text x={plx + 7} y={ply - 5} fill="#9ca3af" fontSize={9}>
              pursuit
            </text>
          </>
        )}
        {/* path-constraint u marker */}
        {evaluated?.path && (
          <circle cx={ox + evaluated.path.x * scale}
            cy={oy + evaluated.path.y * scale} r={3.5}
            fill="#a78bfa" data-testid="follow-path-point" />
        )}
        {/* the framing anchor — DRAGGABLE (governed fol.anchor) */}
        <path
          d={`M ${alx} ${aly - 7} L ${alx + 7} ${aly} L ${alx} ${aly + 7} L ${alx - 7} ${aly} Z`}
          fill="#f59e0b" fillOpacity={anchorGesture ? 0.95 : 0.8}
          stroke="#f59e0b" strokeWidth={1} cursor="grab"
          data-testid="follow-anchor-handle"
          onPointerDown={onAnchorDown}
          onPointerMove={onAnchorMove}
          onPointerUp={onAnchorUp} />
        <text x={alx + 10} y={aly + 12} fill="#fbbf24" fontSize={8}>
          anchor ({Math.round(uv[0] * 100) / 100},
          {" "}{Math.round(uv[1] * 100) / 100})
        </text>
      </svg>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5
        px-1 text-[10px] text-faint" data-testid="follow-eval-readout">
        <span className="font-mono">
          {evaluated
            ? `${evaluated.status}` +
              (evaluated.offset
                ? ` · offset (${Math.round(evaluated.offset[0] * 10) / 10},`
                  + ` ${Math.round(evaluated.offset[1] * 10) / 10})`
                : "") +
              (evaluated.zoom != null
                ? ` · zoom ${Math.round(evaluated.zoom * 1000) / 1000}`
                : "")
            : "no resolved evaluation at this frame"}
        </span>
        <span className="ml-auto">
          {anchorGesture ? "anchor drag — release to commit"
            : "drag ◆ to set the framing anchor"}
          {" · schematic — not rendered output"}
        </span>
      </div>
    </div>
  );
}
