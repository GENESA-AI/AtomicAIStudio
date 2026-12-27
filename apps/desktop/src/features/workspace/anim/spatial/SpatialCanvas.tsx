/** AVEP-3-I2 — composition-coordinate editing canvas (SVG).
 *
 * Presentation layer ONLY: viewport state (zoom/pan) never feeds back
 * into geometry. Aspect-ratio-correct letterboxed mapping between
 * composition pixels (the timeline's width×height space) and screen
 * px; deterministic hit testing lives in pathGeom. All pointer work
 * is reported to the host editor — nothing here stages or commits.
 */

import {
  useCallback, useEffect, useMemo, useRef, useState,
} from "react";
import type { SpatialPathDoc, Pt } from "../spatialEval";
import {
  nodeHandles, nodeIndex, pathBounds, speedSamples,
} from "./pathGeom";

export interface Viewport {
  /** comp-units per screen-px divisor applied around the view centre. */
  zoom: number;
  /** view centre in composition units. */
  cx: number; cy: number;
}

export interface CanvasGeom {
  compW: number; compH: number;
  viewW: number; viewH: number;
}

/** comp → screen. */
export function compToScreen(
  g: CanvasGeom, v: Viewport, x: number, y: number,
): Pt {
  const s = fitScale(g) * v.zoom;
  return [(x - v.cx) * s + g.viewW / 2,
          (y - v.cy) * s + g.viewH / 2];
}
/** screen → comp. */
export function screenToComp(
  g: CanvasGeom, v: Viewport, sx: number, sy: number,
): Pt {
  const s = fitScale(g) * v.zoom;
  return [(sx - g.viewW / 2) / s + v.cx,
          (sy - g.viewH / 2) / s + v.cy];
}
/** letterboxed uniform scale: comp rect → view rect (aspect kept). */
export function fitScale(g: CanvasGeom): number {
  if (g.compW <= 0 || g.compH <= 0 || g.viewW <= 0 || g.viewH <= 0) {
    return 1;
  }
  return Math.min(g.viewW / g.compW, g.viewH / g.compH);
}
export const fitViewport = (g: CanvasGeom): Viewport =>
  ({ zoom: 1, cx: g.compW / 2, cy: g.compH / 2 });

/** Fit a path's bounds into the view (used by "fit to path"). */
export function boundsViewport(
  g: CanvasGeom, doc: SpatialPathDoc, pad = 1.15,
): Viewport {
  const b = pathBounds(doc);
  const w = Math.max(b.x1 - b.x0, 1), h = Math.max(b.y1 - b.y0, 1);
  const s = fitScale(g);
  const zoom = Math.max(0.02, Math.min(64,
    Math.min(g.viewW / (w * pad * s), g.viewH / (h * pad * s))));
  return { zoom, cx: (b.x0 + b.x1) / 2, cy: (b.y0 + b.y1) / 2 };
}

/** SVG path d-string for a doc — exact canonical segment geometry
 * (L for linear, C for cubic), not a resampling. */
export function pathSvgD(d: SpatialPathDoc): string {
  if (!d.nodes.length) return "";
  const parts = [`M ${d.nodes[0].x} ${d.nodes[0].y}`];
  d.segments.forEach((s, i) => {
    const n = d.nodes[(i + 1) % d.nodes.length];
    if (s.kind === "cubic") {
      parts.push(`C ${s.c1![0]} ${s.c1![1]} ${s.c2![0]} ${s.c2![1]} ${n.x} ${n.y}`);
    } else {
      parts.push(`L ${n.x} ${n.y}`);
    }
  });
  if (d.closed) parts.push("Z");
  return parts.join(" ");
}

export interface CanvasProps {
  doc: SpatialPathDoc;
  /** transient (uncommitted) doc while a gesture runs — drawn ghosted. */
  ghost?: SpatialPathDoc | null;
  compW: number; compH: number;
  gridStep: number;             // comp units; 0 hides the grid
  showAxes: boolean; showGuides: boolean;
  selected: ReadonlySet<string>;
  handlesFor: ReadonlySet<string>;   // nodes whose handles show
  /** progress marker at playhead (comp point) + direction + samples. */
  marker?: Pt | null;
  markerDeg?: number | null;
  showSpeedSamples: boolean;
  pending?: boolean;            // pending proposal indicator ring
  bound?: boolean;              // committed binding indicator
  cursorComp?: (p: Pt | null) => void;   // coordinate readout
  onPointerDown?: (e: React.PointerEvent, comp: Pt) => void;
  onPointerMove?: (e: React.PointerEvent, comp: Pt) => void;
  onPointerUp?: (e: React.PointerEvent, comp: Pt) => void;
  onWheel?: (e: React.WheelEvent, comp: Pt) => void;
  viewport: Viewport;
  marqueeRect?: { x0: number; y0: number; x1: number; y1: number } | null;
  snapCue?: Pt | null;
  ariaLabel?: string;
}

export function SpatialCanvas(p: CanvasProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState<[number, number]>([640, 360]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      setSize([Math.max(80, r.width), Math.max(80, r.height)]);
    });
    ro.observe(el);
    const r = el.getBoundingClientRect();
    setSize([Math.max(80, r.width), Math.max(80, r.height)]);
    return () => ro.disconnect();
  }, []);
  const geom: CanvasGeom = useMemo(() => ({
    compW: p.compW, compH: p.compH, viewW: size[0], viewH: size[1],
  }), [p.compW, p.compH, size]);

  const toScr = useCallback((x: number, y: number): Pt =>
    compToScreen(geom, p.viewport, x, y), [geom, p.viewport]);
  const toComp = useCallback((e: { clientX: number; clientY: number }): Pt => {
    const r = ref.current!.getBoundingClientRect();
    return screenToComp(geom, p.viewport,
      e.clientX - r.left, e.clientY - r.top);
  }, [geom, p.viewport]);

  const scale = fitScale(geom) * p.viewport.zoom;
  const gridLines = useMemo(() => {
    if (!p.gridStep || p.gridStep <= 0) return null;
    // keep lines visually sparse: skip steps that would draw < 12 px.
    const step = p.gridStep * scale < 12
      ? p.gridStep * Math.ceil(12 / (p.gridStep * scale)) : p.gridStep;
    const xs: number[] = [], ys: number[] = [];
    for (let x = 0; x <= p.compW + 1e-9; x += step) xs.push(x);
    for (let y = 0; y <= p.compH + 1e-9; y += step) ys.push(y);
    return { xs, ys };
  }, [p.gridStep, scale, p.compW, p.compH]);

  const samples = useMemo(() =>
    p.showSpeedSamples ? speedSamples(p.doc) : [],
  [p.doc, p.showSpeedSamples]);

  const docD = pathSvgD(p.doc);
  const ghostD = p.ghost ? pathSvgD(p.ghost) : null;
  const drawDoc = p.ghost ?? p.doc;

  return (
    <div ref={ref} data-testid="spatial-canvas"
      className="relative h-64 w-full select-none overflow-hidden rounded
        border border-line bg-[#0d0f14] touch-none"
      onPointerDown={(e) => p.onPointerDown?.(e, toComp(e))}
      onPointerMove={(e) => {
        p.cursorComp?.(toComp(e));
        p.onPointerMove?.(e, toComp(e));
      }}
      onPointerUp={(e) => p.onPointerUp?.(e, toComp(e))}
      onPointerLeave={() => p.cursorComp?.(null)}
      onWheel={(e) => p.onWheel?.(e, toComp(e))}
      role="application" aria-label={p.ariaLabel ?? "Spatial path canvas"}>
      <svg width={size[0]} height={size[1]}
        className="absolute inset-0 block">
        {/* composition frame (letterboxed) */}
        {(() => {
          const [fx, fy] = toScr(0, 0);
          const [fx1, fy1] = toScr(p.compW, p.compH);
          return (
            <rect x={fx} y={fy} width={fx1 - fx} height={fy1 - fy}
              fill="#11141c" stroke="#2a3040" strokeWidth={1}
              data-testid="comp-frame" />
          );
        })()}
        {gridLines && gridLines.xs.map((x) => {
          const [sx, sy0] = toScr(x, 0);
          const [, sy1] = toScr(x, p.compH);
          return <line key={`gx${x}`} x1={sx} y1={sy0} x2={sx} y2={sy1}
            stroke="#1c2230" strokeWidth={1} />;
        })}
        {gridLines && gridLines.ys.map((y) => {
          const [sx0, sy] = toScr(0, y);
          const [sx1] = toScr(p.compW, y);
          return <line key={`gy${y}`} x1={sx0} y1={sy} x2={sx1} y2={sy}
            stroke="#1c2230" strokeWidth={1} />;
        })}
        {p.showAxes && (
          <>
            {(() => {
              const [ax, ay0] = toScr(0, 0);
              const [, ay1] = toScr(0, p.compH);
              const [bx0, by] = toScr(0, 0);
              const [bx1] = toScr(p.compW, 0);
              return <>
                <line x1={ax} y1={ay0} x2={ax} y2={ay1}
                  stroke="#39415a" strokeWidth={1} data-testid="axis-x" />
                <line x1={bx0} y1={by} x2={bx1} y2={by}
                  stroke="#39415a" strokeWidth={1} data-testid="axis-y" />
              </>;
            })()}
          </>
        )}
        {p.showGuides && (() => {
          const cx = p.compW / 2, cy = p.compH / 2;
          const [gx, gy0] = toScr(cx, 0);
          const [, gy1] = toScr(cx, p.compH);
          const [hx0, hy] = toScr(0, cy);
          const [hx1] = toScr(p.compW, cy);
          return <>
            <line x1={gx} y1={gy0} x2={gx} y2={gy1}
              stroke="#2e4a52" strokeDasharray="4 4" strokeWidth={1}
              data-testid="guide-v" />
            <line x1={hx0} y1={hy} x2={hx1} y2={hy}
              stroke="#2e4a52" strokeDasharray="4 4" strokeWidth={1}
              data-testid="guide-h" />;
          </>;
        })()}

        {/* committed path (dimmed under a live ghost) */}
        <path d={docD} fill="none"
          stroke={p.ghost ? "#3b4356" : "#4dd0c4"}
          strokeWidth={1.6}
          strokeDasharray={p.ghost ? "5 4" : undefined}
          data-testid="path-committed" />
        {ghostD && (
          <path d={ghostD} fill="none" stroke="#4dd0c4" strokeWidth={1.8}
            data-testid="path-ghost" />
        )}

        {/* speed-spacing samples (parametrically even dots) */}
        {samples.map((s) => {
          const [sx, sy] = toScr(s.pt[0], s.pt[1]);
          return <circle key={`sp${s.u}`} cx={sx} cy={sy} r={2}
            fill="#5c7a99" opacity={0.8} data-testid="speed-dot" />;
        })}

        {/* segment midpoints — insertion affordances */}
        {drawDoc.segments.map((s, i) => {
          const a = drawDoc.nodes[i];
          const b = drawDoc.nodes[(i + 1) % drawDoc.nodes.length];
          const [mx, my] = toScr(
            s.kind === "cubic"
              ? (a.x + 3 * s.c1![0] + 3 * s.c2![0] + b.x) / 8
              : (a.x + b.x) / 2,
            s.kind === "cubic"
              ? (a.y + 3 * s.c1![1] + 3 * s.c2![1] + b.y) / 8
              : (a.y + b.y) / 2);
          return <circle key={`mid${s.id}`} cx={mx} cy={my} r={3}
            fill="#223" stroke="#3f7f78" strokeWidth={1}
            data-testid={`seg-mid-${s.id}`} />;
        })}

        {/* control handles of selected nodes */}
        {drawDoc.nodes.map((n) => {
          if (!p.handlesFor.has(n.id)) return null;
          const i = nodeIndex(drawDoc, n.id);
          const h = nodeHandles(drawDoc, i);
          const [nx, ny] = toScr(n.x, n.y);
          return (
            <g key={`h${n.id}`}>
              {h.out && (() => {
                const [hx, hy] = toScr(h.out.pt[0], h.out.pt[1]);
                return <>
                  <line x1={nx} y1={ny} x2={hx} y2={hy}
                    stroke="#8a6dd8" strokeWidth={1} />
                  <rect x={hx - 3.5} y={hy - 3.5} width={7} height={7}
                    fill="#8a6dd8" stroke="#0d0f14" strokeWidth={1}
                    data-testid={`handle-${drawDoc.segments[h.out.seg].id}-c1`} />
                </>;
              })()}
              {h.in && (() => {
                const [hx, hy] = toScr(h.in.pt[0], h.in.pt[1]);
                return <>
                  <line x1={nx} y1={ny} x2={hx} y2={hy}
                    stroke="#8a6dd8" strokeWidth={1} />
                  <rect x={hx - 3.5} y={hy - 3.5} width={7} height={7}
                    fill="#8a6dd8" stroke="#0d0f14" strokeWidth={1}
                    data-testid={`handle-${drawDoc.segments[h.in.seg].id}-c2`} />
                </>;
              })()}
            </g>
          );
        })}

        {/* nodes */}
        {drawDoc.nodes.map((n) => {
          const [nx, ny] = toScr(n.x, n.y);
          const sel = p.selected.has(n.id);
          return (
            <circle key={`n${n.id}`} cx={nx} cy={ny}
              r={sel ? 5 : 3.6}
              fill={sel ? "#4dd0c4" : "#0d0f14"}
              stroke={sel ? "#aef" : "#4dd0c4"} strokeWidth={1.6}
              data-testid={`node-${n.id}`} />
          );
        })}

        {/* direction glyph at the path midpoint */}
        {drawDoc.segments.length > 0 && (() => {
          const i = Math.floor(drawDoc.segments.length / 2);
          const a = drawDoc.nodes[i];
          const b = drawDoc.nodes[(i + 1) % drawDoc.nodes.length];
          const s = drawDoc.segments[i];
          const [mx, my] = s.kind === "cubic"
            ? [(a.x + 3 * s.c1![0] + 3 * s.c2![0] + b.x) / 8,
               (a.y + 3 * s.c1![1] + 3 * s.c2![1] + b.y) / 8]
            : [(a.x + b.x) / 2, (a.y + b.y) / 2];
          const [sx, sy] = toScr(mx, my);
          const ang = Math.atan2(b.y - a.y, b.x - a.x);
          return (
            <g transform={`translate(${sx} ${sy}) rotate(${ang * 180 / Math.PI})`}
              data-testid="direction-glyph">
              <path d="M 0 0 L -7 -4 L -5 0 L -7 4 Z" fill="#7fd7cd" />
            </g>
          );
        })()}

        {/* progress marker at the playhead */}
        {p.marker && (() => {
          const [mx, my] = toScr(p.marker[0], p.marker[1]);
          return (
            <g data-testid="motion-marker"
              transform={`translate(${mx} ${my}) rotate(${p.markerDeg ?? 0})`}>
              <circle r={6.5} fill="none" stroke="#ffd166" strokeWidth={1.6} />
              <path d="M 0 -6.5 L 4 4.5 L 0 2 L -4 4.5 Z"
                fill="#ffd166" opacity={0.9} />
            </g>
          );
        })()}

        {/* snap feedback */}
        {p.snapCue && (() => {
          const [sx, sy] = toScr(p.snapCue[0], p.snapCue[1]);
          return <circle cx={sx} cy={sy} r={7} fill="none"
            stroke="#ffd166" strokeWidth={1} strokeDasharray="2 2"
            data-testid="snap-cue" />;
        })()}

        {/* marquee */}
        {p.marqueeRect && (() => {
          const [ax, ay] = toScr(p.marqueeRect.x0, p.marqueeRect.y0);
          const [bx, by] = toScr(p.marqueeRect.x1, p.marqueeRect.y1);
          return <rect x={Math.min(ax, bx)} y={Math.min(ay, by)}
            width={Math.abs(bx - ax)} height={Math.abs(by - ay)}
            fill="rgba(77,208,196,0.08)" stroke="#4dd0c4"
            strokeDasharray="4 3" data-testid="marquee-rect" />;
        })()}
      </svg>

      {/* indicators */}
      <div className="pointer-events-none absolute right-1.5 top-1.5 flex
        gap-1 text-[9px]">
        {p.bound && (
          <span className="rounded bg-teal/20 px-1.5 py-0.5 text-teal"
            data-testid="canvas-bound-chip">bound</span>
        )}
        {p.pending && (
          <span className="rounded bg-amber-400/20 px-1.5 py-0.5
            text-amber-200" data-testid="canvas-pending-chip">pending</span>
        )}
      </div>
    </div>
  );
}
