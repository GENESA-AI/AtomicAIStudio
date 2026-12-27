/** AVEP-3-I2 — professional motion path editor.
 *
 * Host for the composition-coordinate canvas: drawing tools,
 * node/handle direct manipulation, node modes, multi-selection,
 * marquee, snapping, numeric inspector, path templates, and the
 * bound clip's progress lane. EVERY authoritative change rides the
 * governed commands — geometry commits via spatial.path.update /
 * .create (expected_path_revision pinned), binding/progress via
 * timeline.spatial.update. Pointer movement never persists: a gesture
 * ends in exactly one bounded commit (or Escape — no mutation).
 */

import {
  useEffect, useMemo, useRef, useState,
} from "react";
import type {
  SpatialBindingRow, SpatialPathRow, TimelineClip, TimelineDetail,
} from "../../../../api/types";
import { listSpatialTemplates } from "../../../../api/client";
import { useApp } from "../../../../stores/appStore";
import {
  evalBinding, parsePathGeometry,
  type Pt, type SpatialPathDoc,
} from "../spatialEval";
import {
  commitSpatial, createTemplatePayload, deleteTemplatePayload,
  opProgressDelete, opProgressMove, opProgressSet,
  updatePathPayload, updatePayload,
} from "../spatialBridge";
import {
  SpatialCanvas, boundsViewport, fitViewport,
  fitScale, type Viewport,
} from "./SpatialCanvas";
import {
  applyNodeMode, convertSegment, deleteNode, hitTest, insertNodeAt,
  marqueeNodes, moveNodes, nodeIndex, setClosed,
  setHandle, setNodePos, snapPoint,
  HIT_TOLERANCE_PX,
  type NodeMode, type SnapSpec,
} from "./pathGeom";
import {
  BUILTINS, builtinGeometry, discardLegacyTemplate,
  instantiateTemplate, legacyToDoc, loadLegacyTemplates, loadNodeModes,
  normalizeTemplate, pruneNodeModes, saveNodeModes,
  type LegacyTemplate, type TemplateRow,
} from "./pathTemplates";
import { clipTlExtent } from "../../timelineMath";

type Tool = "select" | "draw_open" | "draw_closed" | "pan";

interface DrawDraft {
  nodes: { id: string; x: number; y: number }[];
  segments: SpatialPathDoc["segments"];
  /** outgoing handle remembered for the NEXT segment (pen-drag). */
  pendingC1: Pt | null;
  closed: boolean;
}

const num = (v: string): number | null =>
  v.trim() === "" || !Number.isFinite(Number(v)) ? null : Number(v);

export function SpatialEditor({ path, clip, detail, clipLocal, busy,
  onChanged }: {
  path: SpatialPathRow;
  clip: TimelineClip | null;
  detail: TimelineDetail;
  clipLocal: number;
  busy: boolean;
  onChanged: () => Promise<unknown> | void;
}) {
  const projectId = useApp((s) => s.currentProjectId) ?? "";
  const project = useApp((s) => s.currentProject());
  const pendingShared = useApp((s) => s.pendingEdit);
  const doc = useMemo(
    () => parsePathGeometry(path.geometry), [path.geometry]);
  const compW = project?.width || 1920, compH = project?.height || 1080;
  const extent = useMemo(() => {
    if (!clip) return 0;
    return Math.max(1, clipTlExtent(clip, detail));
  }, [clip, detail]);
  const b: SpatialBindingRow | null =
    clip && clip.spatial?.binding?.path_id === path.id
      ? clip.spatial.binding : null;

  const [tool, setTool] = useState<Tool>("select");
  const [ghost, setGhost] = useState<SpatialPathDoc | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [selSeg, setSelSeg] = useState<string | null>(null);
  const [modes, setModes] = useState(
    () => pruneNodeModes(doc, loadNodeModes(path.id)));
  const [viewport, setViewport] = useState<Viewport>(
    () => ({ zoom: 1, cx: compW / 2, cy: compH / 2 }));
  const [snap, setSnap] = useState<SnapSpec>({
    enabled: true, increment: 10, toNodes: true, toGuides: true,
    compW, compH });
  const [snapCue, setSnapCue] = useState<Pt | null>(null);
  const [marquee, setMarquee] =
    useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [cursor, setCursor] = useState<Pt | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [localBusy, setLocalBusy] = useState(false);
  const [draw, setDraw] = useState<DrawDraft | null>(null);
  const [showSpeed, setShowSpeed] = useState(true);
  const [progressVal, setProgressVal] = useState("");
  const [selKeyId, setSelKeyId] = useState<string | null>(null);
  const [userTemplates, setUserTemplates] = useState<TemplateRow[]>([]);
  const [legacyTemplates, setLegacyTemplates] = useState<LegacyTemplate[]>(
    () => loadLegacyTemplates(projectId));
  const [tplName, setTplName] = useState("");
  const drag = useRef<{
    kind: "node" | "handle" | "marquee" | "pan" | "draw" | null;
    start: Pt; last: Pt; ids?: string[];
    seg?: string; which?: "c1" | "c2"; moved?: boolean;
  }>({ kind: null, start: [0, 0], last: [0, 0] });

  const dis = busy || localBusy;
  const shown = draw
    ? { ...draw, nodes: draw.nodes, segments: draw.segments } as SpatialPathDoc
    : ghost ?? doc;

  useEffect(() => {
    // Node ids are recycled — a mode entry for a deleted node must
    // never attach to a new node issued the same id (R02).
    const m = pruneNodeModes(doc, loadNodeModes(path.id));
    setModes(m); saveNodeModes(path.id, m);
  }, [path.id, doc]);
  useEffect(() => {
    // Durable template library — governed rows, not local state.
    let live = true;
    setLegacyTemplates(loadLegacyTemplates(projectId));
    listSpatialTemplates(projectId)
      .then((rows) => { if (live) setUserTemplates(rows); })
      .catch((e) => {
        if (live) setError(e instanceof Error ? e.message : String(e));
      });
    return () => { live = false; };
  }, [projectId]);
  useEffect(() => {
    // Drop selections that no longer exist (committed refresh).
    setSelected((cur) => {
      const live = new Set(doc.nodes.map((n) => n.id));
      const next = new Set([...cur].filter((id) => live.has(id)));
      return next.size === cur.size ? cur : next;
    });
    setSelSeg((s) => s && doc.segments.some((x) => x.id === s) ? s : null);
  }, [doc]);

  const run = async (commit: () => Promise<unknown>): Promise<boolean> => {
    setError(null); setLocalBusy(true);
    try {
      await commit();
      await onChanged();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally { setLocalBusy(false); }
  };

  /** One bounded geometry commit — the result of a completed gesture. */
  const commitDoc = async (
    next: SpatialPathDoc, disclosure?: string,
  ): Promise<boolean> => {
    const ok = await run(() => commitSpatial(projectId,
      "spatial.path.update",
      updatePathPayload({ pathId: path.id, geometry: {
        version: 1, closed: next.closed,
        nodes: next.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y })),
        segments: next.segments.map((s) => ({
          id: s.id, kind: s.kind,
          ...(s.kind === "cubic"
            ? { c1: { x: s.c1![0], y: s.c1![1] },
                c2: { x: s.c2![0], y: s.c2![1] } }
            : {}),
        })) },
      expectedPathRevision: path.revision })));
    if (ok) {
      setGhost(null);
      setNote(disclosure ?? null);
    }
    return ok;
  };

  const createPath = async (
    geometry: ReturnType<typeof builtinGeometry>, name: string,
  ): Promise<void> => {
    await run(() => commitSpatial(projectId, "spatial.path.create",
      { name, geometry }));
  };

  /* ── pointer gestures ──────────────────────────────────────────── */

  /** Screen-px pick radius → composition units, from the canvas'
   * actual rendered box at event time. */
  const tolFor = (e: React.PointerEvent): number => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const s = fitScale({ compW, compH,
      viewW: Math.max(1, r.width), viewH: Math.max(1, r.height) })
      * viewport.zoom;
    return HIT_TOLERANCE_PX / Math.max(1e-9, s);
  };

  const pickMode = (nodeId: string): NodeMode =>
    modes[nodeId] ?? "corner";

  const onDown = (e: React.PointerEvent, c: Pt) => {
    if (dis) return;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    setNote(null);
    const tol = tolFor(e);
    if (tool === "pan") {
      drag.current = { kind: "pan", start: c, last: c };
      return;
    }
    if (tool === "draw_open" || tool === "draw_closed") {
      const s = snapPoint(shown, c[0], c[1], snap, tol);
      const pt: Pt = [s.x, s.y];
      setSnapCue(s.snapped ? pt : null);
      drag.current = { kind: "draw", start: pt, last: pt, moved: false };
      return;
    }
    // select tool
    const handlesShown = new Set(selected);
    if (selSeg) {
      // handles show for nodes of the selected segment too
      const si = nodeIndexSafe(shown, selSeg);
      if (si >= 0) {
        const [a, bb] = [si, (si + 1) % shown.nodes.length];
        handlesShown.add(shown.nodes[a].id);
        handlesShown.add(shown.nodes[bb].id);
      }
    }
    const hit = hitTest(shown, c[0], c[1], tol, [...handlesShown]);
    if (!hit) {
      drag.current = { kind: "marquee", start: c, last: c };
      if (!(e.ctrlKey || e.metaKey)) {
        setSelected(new Set()); setSelSeg(null);
      }
      setMarquee({ x0: c[0], y0: c[1], x1: c[0], y1: c[1] });
      return;
    }
    if (hit.kind === "node") {
      const additive = e.ctrlKey || e.metaKey;
      let ids: string[];
      if (selected.has(hit.nodeId) && !additive) {
        ids = [...selected];
      } else {
        ids = additive
          ? (selected.has(hit.nodeId)
            ? [...selected].filter((x) => x !== hit.nodeId)
            : [...selected, hit.nodeId])
          : [hit.nodeId];
        setSelected(new Set(ids));
        setSelSeg(null);
      }
      if (selected.has(hit.nodeId) && additive) {
        drag.current = { kind: null, start: c, last: c };
        return;
      }
      drag.current = { kind: "node", start: c, last: c,
        ids: selected.has(hit.nodeId) ? [...selected] : [hit.nodeId],
        moved: false };
      return;
    }
    if (hit.kind === "handle") {
      drag.current = { kind: "handle", start: c, last: c,
        seg: hit.segId, which: hit.which, moved: false };
      return;
    }
    // segment — alt-click inserts a node; plain click selects it.
    if (e.altKey) {
      const ins = insertNodeAt(shown, hit.segId,
        Math.min(0.95, Math.max(0.05, hit.t)));
      setSelected(new Set([ins.nodeId]));
      void commitDoc(ins.doc);
      return;
    }
    setSelSeg(hit.segId); setSelected(new Set());
  };

  const nodeIndexSafe = (d: SpatialPathDoc, segId: string): number =>
    d.segments.findIndex((s) => s.id === segId);

  const onMove = (e: React.PointerEvent, c: Pt) => {
    const d = drag.current;
    if (!d.kind) return;
    const tol = tolFor(e);
    if (d.kind === "pan") {
      /* The delta must be computed BEFORE queueing the state update —
       * the updater runs later (deferred when other updates are queued,
       * e.g. the cursor setState fired earlier in this same event) and
       * reads d.last at flush time, by which point it already equals c. */
      const ddx = c[0] - d.last[0], ddy = c[1] - d.last[1];
      setViewport((v) => ({ ...v, cx: v.cx - ddx, cy: v.cy - ddy }));
      d.last = c;
      return;
    }
    if (d.kind === "marquee") {
      d.last = c;
      setMarquee({ x0: d.start[0], y0: d.start[1], x1: c[0], y1: c[1] });
      return;
    }
    if (d.kind === "draw") {
      if (Math.hypot(c[0] - d.start[0], c[1] - d.start[1]) > tol) {
        d.moved = true;
        d.last = c;
      }
      return;
    }
    if (d.kind === "node" && d.ids?.length) {
      const dx = c[0] - d.last[0], dy = c[1] - d.last[1];
      if (dx === 0 && dy === 0) return;
      d.moved = true;
      const s = snapPoint(shown, c[0], c[1], snap, tol,
        d.ids);
      const useSnap = s.snapped !== null && d.ids.length === 1;
      const px = useSnap ? s.x : c[0];
      const py = useSnap ? s.y : c[1];
      setSnapCue(useSnap ? [s.x, s.y] : null);
      setGhost(moveNodes(shown, d.ids, px - d.last[0], py - d.last[1]));
      d.last = [px, py];
      return;
    }
    if (d.kind === "handle" && d.seg && d.which) {
      const ni = d.which === "c1"
        ? nodeIndexSafe(shown, d.seg)
        : (nodeIndexSafe(shown, d.seg) + 1) % shown.nodes.length;
      const nodeId = shown.nodes[ni].id;
      const s = snapPoint(shown, c[0], c[1], snap, tol);
      const pt: Pt = s.snapped ? [s.x, s.y] : c;
      setSnapCue(s.snapped ? pt : null);
      d.moved = true;
      setGhost(setHandle(shown, d.seg, d.which, pt, pickMode(nodeId)));
      d.last = pt;
      return;
    }
  };

  const onUp = async (e: React.PointerEvent, c: Pt) => {
    const d = drag.current;
    drag.current = { kind: null, start: [0, 0], last: [0, 0] };
    if (!d.kind) return;
    if (d.kind === "marquee") {
      setMarquee(null);
      const ids = marqueeNodes(shown,
        d.start[0], d.start[1], c[0], c[1]);
      if (e.ctrlKey || e.metaKey) {
        setSelected((cur) => new Set([...cur, ...ids]));
      } else {
        setSelected(new Set(ids));
      }
      return;
    }
    if (d.kind === "draw") {
      // click = corner (linear); drag = pulled handles (cubic).
      const v: Pt = d.moved
        ? [c[0] - d.start[0], c[1] - d.start[1]] : [0, 0];
      setDraw((cur) => appendDraft(cur, d.start, v,
        tool === "draw_closed"));
      return;
    }
    setSnapCue(null);
    if (d.kind === "node" && d.moved && ghost) {
      await commitDoc(ghost);
      return;
    }
    if (d.kind === "handle" && d.moved && ghost) {
      const ni = d.which === "c1"
        ? nodeIndexSafe(shown, d.seg!)
        : (nodeIndexSafe(shown, d.seg!) + 1) % shown.nodes.length;
      const mode = pickMode(shown.nodes[ni].id);
      await commitDoc(ghost, mode === "smooth" || mode === "unified"
        ? `${mode} handle — opposite handle adjusted per the mode`
        : undefined);
      return;
    }
    setGhost(null);
  };

  /* ── drawing session ───────────────────────────────────────────── */

  const appendDraft = (
    cur: DrawDraft | null, pt: Pt, handleVec: Pt,
    closed: boolean,
  ): DrawDraft => {
    const draft: DrawDraft = cur ?? {
      nodes: [], segments: [], pendingC1: null, closed,
    };
    const id = `n${draft.nodes.length + 1}`;
    const node = { id, x: pt[0], y: pt[1] };
    const nodes = [...draft.nodes, node];
    const segments = [...draft.segments];
    if (draft.nodes.length) {
      const prev = draft.nodes[draft.nodes.length - 1];
      const pulled = handleVec[0] !== 0 || handleVec[1] !== 0;
      const hasIn = draft.pendingC1 !== null;
      if (pulled || hasIn) {
        segments.push({
          id: `s${segments.length + 1}`, kind: "cubic",
          c1: draft.pendingC1 ?? [prev.x, prev.y],
          c2: [pt[0] - handleVec[0], pt[1] - handleVec[1]],
        });
      } else {
        segments.push({ id: `s${segments.length + 1}`,
          kind: "linear", c1: null, c2: null });
      }
    }
    const pendingC1: Pt | null =
      (handleVec[0] !== 0 || handleVec[1] !== 0)
        ? [pt[0] + handleVec[0], pt[1] + handleVec[1]]
        : null;
    return { ...draft, nodes, segments, pendingC1 };
  };

  const finishDraw = async () => {
    if (!draw) return;
    const closed = draw.closed;
    const need = closed ? 3 : 2;
    if (draw.nodes.length < need) {
      setNote(`draw needs ≥${need} nodes — keep placing points or Escape`);
      return;
    }
    const docBuild: SpatialPathDoc = {
      closed,
      nodes: draw.nodes,
      segments: closed
        ? [...draw.segments,
           { id: `s${draw.segments.length + 1}`, kind: "linear" as const,
             c1: null, c2: null }]
        : draw.segments,
    };
    setDraw(null);
    await commitDoc(parsePathGeometry({
      version: 1, closed: docBuild.closed,
      nodes: docBuild.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y })),
      segments: docBuild.segments.map((s) => ({
        id: s.id, kind: s.kind,
        ...(s.kind === "cubic"
          ? { c1: { x: s.c1![0], y: s.c1![1] },
              c2: { x: s.c2![0], y: s.c2![1] } }
          : {}),
      })),
    }));
  };

  /* ── keyboard ──────────────────────────────────────────────────── */

  const onKey = async (e: React.KeyboardEvent) => {
    if (dis) return;
    if (e.key === "Escape") {
      if (draw) { setDraw(null); setNote("drawing cancelled — nothing committed"); }
      setGhost(null); setMarquee(null);
      return;
    }
    if (e.key === "Enter" && draw) { void finishDraw(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
      e.preventDefault();
      setSelected(new Set(shown.nodes.map((n) => n.id)));
      return;
    }
    if (draw) return;
    if (e.key === "Delete" || e.key === "Backspace") {
      if (selKeyId && b) {
        const kid = selKeyId; setSelKeyId(null);
        await run(() => commitSpatial(projectId, "timeline.spatial.update",
          updatePayload(detail, clip!.id, [opProgressDelete(clip!.id, kid)])));
        return;
      }
      if (selected.size) {
        let next = shown;
        let disc: string | undefined;
        for (const id of [...selected].sort(
          (a, bb) => nodeIndex(shown, bb) - nodeIndex(shown, a))) {
          const r = deleteNode(next, id);
          next = r.doc;
          if (r.disclosure) disc = r.disclosure;
        }
        setSelected(new Set());
        await commitDoc(next, disc);
      }
      return;
    }
    const step = e.shiftKey ? 10 : (snap.enabled && snap.increment > 0
      ? snap.increment : 1);
    const d: Record<string, Pt> = {
      ArrowLeft: [-step, 0], ArrowRight: [step, 0],
      ArrowUp: [0, -step], ArrowDown: [0, step],
    };
    const v = d[e.key];
    if (v && selected.size) {
      e.preventDefault();
      await commitDoc(moveNodes(shown, [...selected], v[0], v[1]));
    }
  };

  /* ── progress lane (bound clip only) ───────────────────────────── */

  const progressU = b ? evalBinding(doc, b, clipLocal).u : null;
  const marker = b
    ? (() => {
        const ev = evalBinding(doc, b, clipLocal);
        return { pt: [ev.x, ev.y] as Pt,
          deg: ev.tangent_deg !== null
            ? ev.tangent_deg + (b.direction === "reverse" ? 180 : 0)
              + b.orientation_offset_deg
            : 0 };
      })()
    : null;

  const progressSet = async (frame: number, value: number) => {
    if (!b || !clip) return;
    await run(() => commitSpatial(projectId, "timeline.spatial.update",
      updatePayload(detail, clip.id, [opProgressSet(clip.id, {
        frame, frameDomain: b.time_domain, value })])));
  };
  const progressMove = async (keyId: string, frame: number) => {
    if (!b || !clip) return;
    await run(() => commitSpatial(projectId, "timeline.spatial.update",
      updatePayload(detail, clip.id, [opProgressMove(clip.id, {
        keyId, frame, frameDomain: b.time_domain })])));
  };

  /* ── inspector helpers ─────────────────────────────────────────── */

  const selNode = selected.size === 1
    ? shown.nodes.find((n) => n.id === [...selected][0]) ?? null : null;
  const selSegRow = selSeg
    ? shown.segments.find((s) => s.id === selSeg) ?? null : null;

  /* ── render ────────────────────────────────────────────────────── */

  return (
    <div className="mt-2 rounded border border-line bg-panel p-2"
      data-testid="spatial-editor" tabIndex={0}
      onKeyDown={(e) => void onKey(e)}
      aria-label="Motion path editor">
      {/* toolbar */}
      <div className="flex flex-wrap items-center gap-1 text-[10px]">
        {([
          ["select", "Select"], ["draw_open", "Draw open"],
          ["draw_closed", "Draw closed"], ["pan", "Pan"],
        ] as [Tool, string][]).map(([t, label]) => (
          <button key={t} onClick={() => { setTool(t); setDraw(null); }}
            aria-pressed={tool === t}
            data-testid={`tool-${t}`}
            className={tool === t
              ? "rounded bg-teal/20 px-2 py-1 text-teal"
              : "rounded border border-line px-2 py-1 text-muted hover:text-fg"}>
            {label}
          </button>
        ))}
        <span className="mx-1 border-l border-line pl-1" />
        <button onClick={() => setViewport(fitViewport(
            { compW, compH, viewW: 640, viewH: 360 }))}
          className="rounded border border-line px-2 py-1 text-muted hover:text-fg"
          data-testid="fit-comp">Fit comp</button>
        <button onClick={() => setViewport(boundsViewport(
            { compW, compH, viewW: 640, viewH: 360 }, shown))}
          className="rounded border border-line px-2 py-1 text-muted hover:text-fg"
          data-testid="fit-path">Fit path</button>
        <span className="text-faint">zoom</span>
        <input type="number" min={5} max={800}
          value={Math.round(viewport.zoom * 100)}
          onChange={(e) => {
            const z = Number(e.target.value);
            if (Number.isFinite(z)) {
              setViewport((v) =>
                ({ ...v, zoom: Math.min(64, Math.max(0.02, z / 100)) }));
            }
          }}
          aria-label="Zoom percent"
          className="w-14 rounded border border-line bg-card px-1 py-0.5" />
        <span className="text-faint">%</span>
        <label className="ml-1 flex items-center gap-1 text-muted">
          <input type="checkbox" checked={snap.enabled}
            onChange={(e) => setSnap({ ...snap, enabled: e.target.checked })}
            data-testid="snap-toggle" />
          snap
        </label>
        <input type="number" min={0} value={snap.increment}
          onChange={(e) => setSnap({ ...snap,
            increment: Math.max(0, Number(e.target.value) || 0) })}
          aria-label="Snap increment"
          className="w-12 rounded border border-line bg-card px-1 py-0.5" />
        <label className="flex items-center gap-1 text-muted">
          <input type="checkbox" checked={snap.toNodes}
            onChange={(e) => setSnap({ ...snap, toNodes: e.target.checked })} />
          nodes</label>
        <label className="flex items-center gap-1 text-muted">
          <input type="checkbox" checked={snap.toGuides}
            onChange={(e) => setSnap({ ...snap, toGuides: e.target.checked })} />
          guides</label>
        <label className="ml-auto flex items-center gap-1 text-muted">
          <input type="checkbox" checked={showSpeed}
            onChange={(e) => setShowSpeed(e.target.checked)}
            data-testid="speed-toggle" />
          speed spacing
        </label>
      </div>

      {draw && (
        <div className="mt-1 flex items-center gap-2 rounded border
          border-teal/40 bg-teal/5 px-2 py-1 text-[10px] text-teal"
          data-testid="draw-status">
          Drawing {draw.closed ? "closed" : "open"} path —
          {draw.nodes.length} node(s) · click adds a corner, drag pulls
          handles · <button onClick={() => void finishDraw()}
            className="rounded bg-action px-1.5 text-ink"
            data-testid="draw-finish">Finish (Enter)</button>
          <button onClick={() => setDraw(null)}
            className="rounded border border-line px-1.5 text-muted"
            data-testid="draw-cancel">Cancel (Esc)</button>
        </div>
      )}

      <div className="mt-1.5">
        <SpatialCanvas
          doc={doc} ghost={draw
            ? { closed: draw.closed, nodes: draw.nodes,
                segments: draw.segments } as SpatialPathDoc
            : ghost}
          compW={compW} compH={compH}
          gridStep={snap.enabled ? snap.increment : 0}
          showAxes showGuides
          selected={selected} handlesFor={selected}
          marker={marker?.pt ?? null} markerDeg={marker?.deg ?? null}
          showSpeedSamples={showSpeed}
          pending={!!pendingShared && pendingShared.timelineId === detail.id}
          bound={!!b}
          cursorComp={setCursor}
          viewport={viewport}
          marqueeRect={marquee} snapCue={snapCue}
          onPointerDown={onDown} onPointerMove={onMove}
          onPointerUp={(e, c) => void onUp(e, c)}
          onWheel={(e, c) => {
            const f = e.deltaY < 0 ? 1.1 : 1 / 1.1;
            setViewport((v) => {
              const zoom = Math.min(64, Math.max(0.02, v.zoom * f));
              // zoom anchored at the cursor's comp point
              const g = { compW, compH, viewW: 640, viewH: 360 };
              const s0 = fitScale(g) * v.zoom, s1 = fitScale(g) * zoom;
              const dx = c[0] - v.cx, dy = c[1] - v.cy;
              return { zoom,
                cx: c[0] - dx * (s0 / s1), cy: c[1] - dy * (s0 / s1) };
            });
          }} />
      </div>

      {/* coordinate readout + status */}
      <div className="mt-1 flex flex-wrap items-center gap-3 text-[10px] text-faint"
        data-testid="canvas-status">
        <span>{cursor ? `x ${cursor[0].toFixed(1)} · y ${cursor[1].toFixed(1)}` : "—"}</span>
        <span>path r{path.revision} · {doc.nodes.length} nodes ·
          {" "}{doc.segments.length} segs · {doc.closed ? "closed" : "open"}</span>
        {b && <span>bound clip {clip!.id.slice(-6)} · u {progressU?.toFixed(3)}</span>}
        {note && <span className="text-amber-200" data-testid="editor-note">{note}</span>}
        {error && <span className="text-red-300" role="alert">{error}</span>}
      </div>

      {/* inspector — selected node / segment */}
      {(selNode || selSegRow) && !draw && (
        <div className="mt-1.5 flex flex-wrap items-end gap-2 rounded
          border border-line bg-card p-2 text-[10px]"
          data-testid="editor-inspector">
          {selNode && (
            <>
              <span className="text-faint">node {selNode.id}</span>
              {(["x", "y"] as const).map((ax) => (
                <label key={ax} className="text-muted">{ax}
                  <input type="number" step="any"
                    defaultValue={Math.round(selNode[ax] * 100) / 100}
                    key={`${selNode.id}-${ax}-${selNode[ax]}`}
                    onBlur={(e) => {
                      const v = num(e.target.value);
                      if (v === null) return;
                      const nx = ax === "x" ? v : selNode.x;
                      const ny = ax === "y" ? v : selNode.y;
                      if (nx === selNode.x && ny === selNode.y) return;
                      void commitDoc(setNodePos(shown, selNode.id, nx, ny));
                    }}
                    aria-label={`Node ${ax}`}
                    className="ml-1 w-20 rounded border border-line bg-panel px-1 py-0.5" />
                </label>
              ))}
              <label className="text-muted">mode
                <select value={pickMode(selNode.id)}
                  onChange={(e) => {
                    const m = e.target.value as NodeMode;
                    const next = { ...modes, [selNode.id]: m };
                    setModes(next); saveNodeModes(path.id, next);
                    const r = applyNodeMode(shown, selNode.id, m);
                    if (r.disclosure) setNote(r.disclosure);
                    if (r.doc !== shown) void commitDoc(r.doc, r.disclosure);
                  }}
                  aria-label="Node mode"
                  data-testid="node-mode"
                  className="ml-1 rounded border border-line bg-panel px-1 py-0.5">
                  {(["corner", "smooth", "unified", "independent"] as const)
                    .map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
              </label>
              <button disabled={dis}
                onClick={async () => {
                  const r = deleteNode(shown, selNode.id);
                  setSelected(new Set());
                  await commitDoc(r.doc, r.disclosure);
                }}
                className="rounded border border-line px-2 py-0.5 text-muted hover:text-red-300"
                data-testid="delete-node">Delete node</button>
            </>
          )}
          {selSegRow && (
            <>
              <span className="text-faint">seg {selSegRow.id}</span>
              <label className="text-muted">kind
                <select value={selSegRow.kind}
                  onChange={async (e) => {
                    const k = e.target.value as "linear" | "cubic";
                    const r = convertSegment(shown, selSegRow.id, k);
                    if (r.disclosure) setNote(r.disclosure);
                    if (r.doc !== shown) await commitDoc(r.doc, r.disclosure);
                  }}
                  aria-label="Segment kind"
                  data-testid="seg-kind"
                  className="ml-1 rounded border border-line bg-panel px-1 py-0.5">
                  <option value="linear">linear</option>
                  <option value="cubic">cubic</option>
                </select>
              </label>
              <button disabled={dis}
                onClick={() => {
                  const ins = insertNodeAt(shown, selSegRow.id, 0.5);
                  setSelected(new Set([ins.nodeId]));
                  void commitDoc(ins.doc);
                }}
                className="rounded border border-line px-2 py-0.5 text-muted hover:text-fg"
                data-testid="insert-node">Insert node</button>
            </>
          )}
          <label className="ml-auto text-muted">path
            <select value={shown.closed ? "closed" : "open"}
              onChange={async (e) => {
                const r = setClosed(shown, e.target.value === "closed");
                if (r.disclosure) setNote(r.disclosure);
                if (r.doc !== shown) await commitDoc(r.doc, r.disclosure);
              }}
              aria-label="Path topology"
              data-testid="path-closed"
              className="ml-1 rounded border border-line bg-panel px-1 py-0.5">
              <option value="open">open</option>
              <option value="closed">closed</option>
            </select>
          </label>
        </div>
      )}

      {/* templates */}
      <div className="mt-1.5 flex flex-wrap items-end gap-2 rounded
        border border-line bg-card p-2 text-[10px]"
        data-testid="editor-templates">
        <span className="text-faint">templates</span>
        {BUILTINS.map((t) => (
          <button key={t.id} disabled={dis}
            title={t.summary}
            onClick={() => void createPath(
              builtinGeometry(t.id,
                { direction: "left", compW, compH }),
              `${t.label}`)}
            className="rounded border border-line px-2 py-0.5 text-muted
              hover:text-teal disabled:opacity-40"
            data-testid={`tpl-${t.id}`}>
            {t.label}
          </button>
        ))}
        <span className="border-l border-line pl-2" />
        <input value={tplName} onChange={(e) => setTplName(e.target.value)}
          placeholder="template name" aria-label="Template name"
          className="w-24 rounded border border-line bg-panel px-1 py-0.5" />
        <button disabled={dis || !tplName.trim()}
          onClick={() => void run(async () => {
            const doc = normalizeTemplate(shown, tplName.trim(), path.id);
            await commitSpatial(projectId, "spatial.template.create",
              createTemplatePayload({
                name: tplName.trim(), template: doc, scope: "project",
              }));
            setUserTemplates(await listSpatialTemplates(projectId));
            setTplName("");
            setNote("captured to the project template library — a " +
              "durable governed entity (backup + duplication safe)");
          })}
          className="rounded border border-line px-2 py-0.5 text-muted hover:text-fg"
          data-testid="tpl-capture">Capture</button>
        {userTemplates.map((t) => (
          <span key={t.id} className="flex items-center gap-1">
            <button disabled={dis}
              title={`${t.scope} template · rev ${t.revision}`}
              onClick={() => void createPath(
                instantiateTemplate(t.template, {
                  x: compW * 0.1, y: compH * 0.1,
                  w: compW * 0.8, h: compH * 0.8 }),
                t.name)}
              className="rounded border border-teal/40 px-2 py-0.5 text-teal"
              data-testid={`tpl-use-${t.name}`}>{t.name}</button>
            <button disabled={dis}
              onClick={() => void run(async () => {
                await commitSpatial(projectId, "spatial.template.delete",
                  deleteTemplatePayload(t.id, t.revision));
                setUserTemplates(await listSpatialTemplates(projectId));
              })}
              aria-label={`Delete template ${t.name}`}
              className="text-faint hover:text-red-300
                disabled:opacity-40">✕</button>
          </span>
        ))}
        {legacyTemplates.length > 0 && (
          <span className="flex items-center gap-1 border-l border-line pl-2"
            data-testid="legacy-templates">
            <span className="text-faint">local:</span>
            {legacyTemplates.map((t) => (
              <span key={t.name} className="flex items-center gap-0.5">
                <button disabled={dis}
                  title={"legacy localStorage capture — not durable; " +
                    "save it to the library or discard it"}
                  onClick={() => void run(async () => {
                    await commitSpatial(projectId,
                      "spatial.template.create",
                      createTemplatePayload({
                        name: t.name, template: legacyToDoc(t),
                        scope: "project",
                      }));
                    discardLegacyTemplate(projectId, t.name);
                    setLegacyTemplates(loadLegacyTemplates(projectId));
                    setUserTemplates(
                      await listSpatialTemplates(projectId));
                  })}
                  className="rounded border border-amber-400/40 px-2 py-0.5
                    text-amber-300"
                  data-testid={`tpl-legacy-${t.name}`}>{t.name} → save</button>
                <button disabled={dis}
                  onClick={() => {
                    discardLegacyTemplate(projectId, t.name);
                    setLegacyTemplates(loadLegacyTemplates(projectId));
                  }}
                  aria-label={`Discard legacy template ${t.name}`}
                  className="text-faint hover:text-red-300
                    disabled:opacity-40">✕</button>
              </span>
            ))}
          </span>
        )}
      </div>

      {/* progress lane — bound clip's progress channel on the shared
          clip-local ruler; every op rides timeline.spatial.update */}
      {b && clip && (
        <div className="mt-1.5 rounded border border-line bg-card p-2"
          data-testid="progress-lane">
          <div className="flex items-center gap-2 text-[10px] text-faint">
            <span>progress keys · {b.time_domain} · mode {b.mode}
              {" · "}{b.direction}
              {b.orientation !== "none" &&
                ` · ${b.orientation} ${b.orientation_offset_deg}°`}</span>
            <span className="ml-auto">static u =
              {" "}{b.static_progress ?? "none"}</span>
          </div>
          <div className="relative mt-1 h-8 rounded border border-line bg-panel"
            onPointerDown={(e) => {
              if (dis) return;
              const r = (e.currentTarget as HTMLElement)
                .getBoundingClientRect();
              const f = Math.round(((e.clientX - r.left) / r.width) * extent);
              const v = num(progressVal) ?? b.static_progress ?? 0;
              void progressSet(Math.max(0, Math.min(extent, f)),
                Math.max(0, Math.min(1, v)));
            }}
            data-testid="progress-ruler">
            {b.keys.map((k) => {
              const disp = k.frame + b.origin_tl_frames;
              const x = `${(disp / extent) * 100}%`;
              const sel = selKeyId === k.id;
              return (
                <button key={k.id}
                  onClick={() => setSelKeyId(sel ? null : k.id)}
                  title={`key ${k.id} · frame ${disp} · u ${k.value} · ${k.interp}`}
                  className={`absolute top-1/2 h-4 w-2 -translate-x-1/2
                    -translate-y-1/2 rounded-sm border ${sel
                      ? "border-amber-300 bg-amber-300/70"
                      : "border-teal bg-teal/60"}`}
                  style={{ left: x }}
                  data-testid={`pkey-${k.id}`} />
              );
            })}
            <span className="absolute top-0 h-full border-l border-amber-300/70"
              style={{ left: `${(Math.max(0, Math.min(extent, clipLocal)) / extent) * 100}%` }}
              data-testid="progress-playhead" />
          </div>
          <div className="mt-1 flex flex-wrap items-end gap-2 text-[10px]">
            <label className="text-muted">u
              <input value={progressVal}
                onChange={(e) => setProgressVal(e.target.value)}
                placeholder={progressU !== null ? progressU.toFixed(2) : "0.00"}
                inputMode="decimal" aria-label="Progress u"
                className="ml-1 w-14 rounded border border-line bg-panel px-1 py-0.5" />
            </label>
            <button disabled={dis}
              onClick={() => void progressSet(Math.round(clipLocal),
                num(progressVal) ?? b.static_progress ?? 0)}
              className="rounded border border-line px-2 py-0.5 text-muted hover:text-fg"
              data-testid="pkey-add">Key at playhead</button>
            {selKeyId && (
              <>
                <label className="text-muted">move to frame
                  <input type="number"
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        const f = Number((e.target as HTMLInputElement).value);
                        if (Number.isFinite(f)) {
                          void progressMove(selKeyId, f);
                          setSelKeyId(null);
                        }
                      }
                    }}
                    aria-label="Move key to frame"
                    className="ml-1 w-16 rounded border border-line bg-panel px-1 py-0.5" />
                </label>
                <button disabled={dis}
                  onClick={async () => {
                    const kid = selKeyId; setSelKeyId(null);
                    await run(() => commitSpatial(projectId,
                      "timeline.spatial.update",
                      updatePayload(detail, clip.id,
                        [opProgressDelete(clip.id, kid)])));
                  }}
                  className="rounded border border-line px-2 py-0.5 text-muted hover:text-red-300"
                  data-testid="pkey-del">Delete key</button>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
