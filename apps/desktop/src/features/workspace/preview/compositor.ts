/**
 * AVEP-P1-I12 — the interactive composite.
 *
 * `compositePlan` is pure: committed detail + output frame → ordered
 * draw operations mirroring the export's overlay chain (track position
 * ascending = bottom→top; each clip windows on [start, occ_end); every
 * clip is aspect-fitted to the canvas then carried through the canonical
 * transform). `drawPlan` applies it to a CanvasRenderingContext2D — the
 * rasterization is approximate (canvas), the geometry is canonical.
 */
import type { TimelineClip, TimelineDetail } from "../../../api/types";
import type { TimelineAdmission } from "./mediaCaps";
import {
  clipMatrix, clipPresentsAt, clipTransformAt, fitDims,
  sourceMapping, type Matrix,
} from "./frameMap";
import type { Drawable } from "./frameSource";

export interface CanvasSize { w: number; h: number }

/** Canvas for the preview composite — 'source'-profile semantics:
 * max contributing source dims, even-rounded (mirrors
 * composite_canvas(profile='source')). */
export function previewCanvas(
  detail: TimelineDetail,
  dimsOf: (clip: TimelineClip) => { w: number; h: number } | null,
): CanvasSize {
  let w = 0, h = 0;
  for (const c of detail.clips) {
    const t = detail.tracks.find((x) => x.id === c.track_id);
    if (!t || !t.visible || t.kind === "audio") continue;
    const d = dimsOf(c);
    if (!d) continue;
    w = Math.max(w, d.w); h = Math.max(h, d.h);
  }
  if (!w || !h) { w = 1280; h = 720; }
  return { w: Math.max(2, w - (w % 2)), h: Math.max(2, h - (h % 2)) };
}

export interface DrawOp {
  clipId: string;
  kind: "clip" | "refused";
  /** Source frame index the op needs (video sources). */
  frameIdx: number;
  winLo: number;
  winHi: number;
  /** seekS for the static path (mid-frame). */
  seekS: number;
  /** Canvas-space affine [a,b,c,d,e,f] for the fitted rect. */
  matrix: Matrix;
  fittedW: number;
  fittedH: number;
  bx: number;
  by: number;
  opacity: number;
}

/** Ordered draw ops at output frame n — bottom→top. Refused clips get
 * a 'refused' op (explicit placeholder — never silently omitted). */
export function compositePlan(
  detail: TimelineDetail, admission: TimelineAdmission, n: number,
): DrawOp[] {
  const entries = detail.clips
    .filter((c) => clipPresentsAt(c,
      detail.tracks.find((t) => t.id === c.track_id), detail, n))
    .map((c) => ({
      c,
      pos: detail.tracks.find((t) => t.id === c.track_id)!.position,
    }))
    .sort((a, b) => a.pos - b.pos
      || a.c.start_frames - b.c.start_frames);
  const ops: DrawOp[] = [];
  for (const { c } of entries) {
    const ad = admission.byClip[c.id];
    const map = sourceMapping(c, detail, n)!;
    const base = {
      clipId: c.id, frameIdx: map.frameIdx,
      winLo: map.winLo, winHi: map.winHi, seekS: map.seekS,
      bx: 0, by: 0, fittedW: 0, fittedH: 0,
      matrix: [1, 0, 0, 1, 0, 0] as Matrix, opacity: 1,
    };
    if (!ad || ad.mode === "refused"
        // AVEP-3-I1/I5 — a committed ENABLED spatial binding renders
        // in the FFmpeg export; live preview still draws the honest
        // placeholder (preview-side motion composition is out of I5
        // scope). Never silently drawn as the pre-spatial result.
        || (c.spatial?.binding?.enabled ?? false)) {
      ops.push({ ...base, kind: "refused" });
      continue;
    }
    const cf = n - c.start_frames;
    const params = clipTransformAt(c.animation, cf, {
      inFrame: c.in_frame,
      rateNum: c.src_fps_num * detail.fps_den,
      rateDen: c.src_fps_den * detail.fps_num,
    });
    ops.push({ ...base, kind: "clip", opacity: params.opacity ?? 1,
      // fitted dims + bx/by filled once dims are known (drawPlan).
      // matrix is rebuilt there with real fw/fh.
    });
  }
  return ops;
}

/** Per-op geometry finalization once source dims are known (dims arrive
 * with the decoded drawable). */
export function finalizeOp(
  op: DrawOp, detail: TimelineDetail, clip: TimelineClip,
  canvas: CanvasSize, srcW: number, srcH: number, n: number,
): DrawOp {
  const [fw, fh] = fitDims(srcW, srcH, canvas.w, canvas.h);
  if (fw < 1 || fh < 1) return op;
  const bx = (canvas.w - fw) / 2, by = (canvas.h - fh) / 2;
  const cf = n - clip.start_frames;
  const params = clipTransformAt(clip.animation, cf, {
    inFrame: clip.in_frame,
    rateNum: clip.src_fps_num * detail.fps_den,
    rateDen: clip.src_fps_den * detail.fps_num,
  });
  return {
    ...op, fittedW: fw, fittedH: fh, bx, by,
    opacity: params.opacity ?? 1,
    matrix: clipMatrix(params, fw, fh, bx, by),
  };
}

/** Minimal ctx surface — recordable in tests. */
export interface Ctx2d {
  save(): void; restore(): void;
  transform(a: number, b: number, c: number, d: number,
            e: number, f: number): void;
  drawImage(src: CanvasImageSource, sx: number, sy: number,
            sw: number, sh: number, dx: number, dy: number,
            dw: number, dh: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  globalAlpha: number;
  fillStyle: string | CanvasGradient | CanvasPattern;
  canvas: { width: number; height: number };
}

export interface DrawResult {
  drawn: string[];
  refused: string[];
  pending: string[];   // ops whose drawable wasn't ready
}

/** Draw one frame: black base, then ops bottom→top. Missing drawables
 * list as 'pending' (state surfaces decide whether to badge). */
export function drawPlan(
  ctx: Ctx2d, ops: DrawOp[],
  drawableOf: (op: DrawOp) => Drawable | null,
  canvas: CanvasSize,
): DrawResult {
  const res: DrawResult = { drawn: [], refused: [], pending: [] };
  ctx.save();
  ctx.globalAlpha = 1; ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, canvas.w, canvas.h);
  for (const op of ops) {
    if (op.kind === "refused") {
      res.refused.push(op.clipId);
      ctx.save();
      ctx.globalAlpha = 1;
      ctx.fillStyle = "#202430";
      ctx.fillRect(canvas.w * 0.05, canvas.h * 0.05,
        canvas.w * 0.9, canvas.h * 0.9);
      ctx.fillStyle = "#c0392b";
      const s = Math.max(8, canvas.h * 0.06);
      for (let x = -canvas.h; x < canvas.w; x += s * 2) {
        ctx.fillRect(x + canvas.w * 0.05, canvas.h * 0.05, s, s * 0.4);
        ctx.fillRect(x + canvas.w * 0.05 + s,
          canvas.h * 0.95 - s * 0.4, s, s * 0.4);
      }
      ctx.restore();
      continue;
    }
    const d = drawableOf(op);
    if (!d || !d.draw) { res.pending.push(op.clipId); continue; }
    res.drawn.push(op.clipId);
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, op.opacity));
    const [a, b, c2, d2, e, f] = op.matrix;
    ctx.transform(a, b, c2, d2, e, f);
    ctx.drawImage(d.draw, 0, 0, d.w, d.h, 0, 0, op.fittedW, op.fittedH);
    ctx.restore();
  }
  ctx.restore();
  return res;
}
