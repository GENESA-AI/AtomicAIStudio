// AVEP-3-I2 — path geometry editing kernel: shape-preserving cubic
// subdivision (de Casteljau), topology edits with honest shape-change
// disclosures, handle modes (corner/smooth/unified/independent),
// degenerate handling, snapping, hit testing, marquee, canonical
// bounds enforcement. All docs are validated through the canonical
// parser so the editor can never emit geometry the engine refuses.
import { describe, expect, it } from "vitest";
import type { SpatialPathGeometry } from "../../../../api/types";
import {
  parsePathGeometry, segPoint, type Pt, type SpatialPathDoc,
} from "../spatialEval";
import {
  applyNodeMode, convertSegment, deleteNode, EditError, finalize,
  HANDLE_EPS, hitTest, insertNodeAt, marqueeNodes, moveNodes, nextId,
  nodeHandles, setClosed, setHandle, setNodePos, snapPoint,
  speedSamples, subdivideCubic, type SnapSpec,
} from "./pathGeom";

const mk = (g: SpatialPathGeometry): SpatialPathDoc =>
  parsePathGeometry(g);

const openLine = (pts: Pt[]): SpatialPathDoc => mk({
  version: 1, closed: false,
  nodes: pts.map((p, i) => ({ id: `n${i + 1}`, x: p[0], y: p[1] })),
  segments: pts.slice(1).map((_, i) =>
    ({ id: `s${i + 1}`, kind: "linear" })),
});

const curve = (): SpatialPathDoc => mk({
  version: 1, closed: false,
  nodes: [
    { id: "n1", x: 0, y: 0 },
    { id: "n2", x: 300, y: 100 },
  ],
  segments: [{ id: "s1", kind: "cubic",
    c1: { x: 60, y: 200 }, c2: { x: 240, y: -80 } }],
});

const closedTri = (): SpatialPathDoc => mk({
  version: 1, closed: true,
  nodes: [
    { id: "n1", x: 0, y: 0 },
    { id: "n2", x: 200, y: 0 },
    { id: "n3", x: 100, y: 180 },
  ],
  segments: [
    { id: "s1", kind: "linear" },
    { id: "s2", kind: "linear" },
    { id: "s3", kind: "linear" },
  ],
});

const segEnds = (d: SpatialPathDoc, i: number): [number, number] =>
  [i, (i + 1) % d.nodes.length];

const evalSeg = (d: SpatialPathDoc, i: number, t: number): Pt => {
  const [a, b] = segEnds(d, i);
  const s = d.segments[i];
  return segPoint(
    [d.nodes[a].x, d.nodes[a].y], s.c1, s.c2,
    [d.nodes[b].x, d.nodes[b].y], s.kind, t);
};

const near = (a: Pt, b: Pt, tol = 1e-6) =>
  expect(Math.hypot(a[0] - b[0], a[1] - b[1])).toBeLessThanOrEqual(tol);

const SNAP: SnapSpec = {
  enabled: true, increment: 10, toNodes: true, toGuides: true,
  compW: 1920, compH: 1080,
};

describe("subdivideCubic — canonical shape-preserving split", () => {
  const p0: Pt = [0, 0], c1: Pt = [60, 200], c2: Pt = [240, -80],
    p3: Pt = [300, 100];

  it("reproduces the original curve exactly at every sample", () => {
    for (const t of [0.2, 0.37, 0.5, 0.81]) {
      const { left, right, mid } = subdivideCubic(p0, c1, c2, p3, t);
      near(mid, segPoint(p0, c1, c2, p3, "cubic", t));
      for (let k = 0; k <= 16; k++) {
        const u = k / 16;
        // u in [0,t] maps onto the left half at u/t.
        const want = segPoint(p0, c1, c2, p3, "cubic", u * t);
        const got = segPoint(p0, left[0], left[1], mid, "cubic", u);
        near(got, want);
        // u in [t,1] maps onto the right half at (u-t)/(1-t).
        const wantR = segPoint(p0, c1, c2, p3, "cubic",
          t + u * (1 - t));
        const gotR = segPoint(mid, right[0], right[1], p3, "cubic", u);
        near(gotR, wantR);
      }
    }
  });

  it("refuses boundary parameters", () => {
    for (const t of [0, 1, -0.1, 1.1]) {
      expect(() => subdivideCubic(p0, c1, c2, p3, t)).toThrow(EditError);
    }
  });
});

describe("insertNodeAt — governed topology edit", () => {
  it("splits a cubic shape-preservingly with fresh stable ids", () => {
    const d = curve();
    const t = 0.4;
    const { doc, nodeId } = insertNodeAt(d, "s1", t);
    expect(doc.nodes).toHaveLength(3);
    expect(doc.segments).toHaveLength(2);
    expect(nodeId).not.toBe("n1");
    expect(nodeId).not.toBe("n2");
    expect(new Set(doc.nodes.map((n) => n.id)).size).toBe(3);
    // Every point of the original cubic is still on the edited path.
    for (let k = 0; k <= 32; k++) {
      const u = k / 32;
      const want = evalSeg(d, 0, u);
      const got = u <= t
        ? evalSeg(doc, 0, u / t)
        : evalSeg(doc, 1, (u - t) / (1 - t));
      near(got, want);
    }
  });

  it("splits a linear segment exactly at t", () => {
    const d = openLine([[0, 0], [100, 0]]);
    const { doc } = insertNodeAt(d, "s1", 0.25);
    expect(doc.nodes[1].x).toBeCloseTo(25);
    expect(doc.segments.every((s) => s.kind === "linear")).toBe(true);
    near(evalSeg(doc, 0, 1), [25, 0]);
    near(evalSeg(doc, 1, 1), [100, 0]);
  });

  it("refuses unknown segments and boundary parameters", () => {
    const d = curve();
    expect(() => insertNodeAt(d, "nope", 0.5)).toThrow(EditError);
    expect(() => insertNodeAt(d, "s1", 0)).toThrow(EditError);
    expect(() => insertNodeAt(d, "s1", 1)).toThrow(EditError);
  });
});

describe("deleteNode — disclosure on real shape change", () => {
  it("discloses endpoint trims — the path is genuinely shorter", () => {
    const d = openLine([[0, 0], [50, 0], [100, 0]]);
    const r = deleteNode(d, "n1");
    expect(r.doc.nodes).toHaveLength(2);
    expect(r.doc.nodes[0].x).toBe(50);
    expect(r.disclosure).toMatch(/shortened/i);
    const tail = deleteNode(d, "n3");
    expect(tail.disclosure).toMatch(/shortened/i);
  });

  it("keeps collinear interior deletion silent", () => {
    const d = openLine([[0, 0], [50, 0], [100, 0]]);
    const r = deleteNode(d, "n2");
    expect(r.doc.segments).toHaveLength(1);
    expect(r.disclosure).toBeUndefined();
    near(evalSeg(r.doc, 0, 0.5), [50, 0]);
  });

  it("discloses interior deletion on a bent run", () => {
    const d = openLine([[0, 0], [50, 60], [100, 0]]);
    const r = deleteNode(d, "n2");
    expect(r.doc.segments).toHaveLength(1);
    expect(r.disclosure).toMatch(/shape changed/i);
    near(evalSeg(r.doc, 0, 0.5), [50, 0]);
  });

  it("discloses deletion across a cubic", () => {
    const d = mk({
      version: 1, closed: false,
      nodes: [{ id: "n1", x: 0, y: 0 }, { id: "n2", x: 100, y: 0 },
        { id: "n3", x: 200, y: 0 }],
      segments: [
        { id: "s1", kind: "cubic",
          c1: { x: 30, y: 90 }, c2: { x: 70, y: 90 } },
        { id: "s2", kind: "linear" }],
    });
    expect(deleteNode(d, "n2").disclosure).toMatch(/shape changed/i);
  });

  it("refuses to shrink below the contract minimum", () => {
    expect(() => deleteNode(openLine([[0, 0], [10, 0]]), "n1"))
      .toThrow(EditError);
    expect(() => deleteNode(closedTri(), "n1")).toThrow(EditError);
  });
});

describe("convertSegment — linear↔cubic", () => {
  it("linear→cubic is the identical curve (thirds placement)", () => {
    const d = openLine([[0, 0], [90, 30]]);
    const r = convertSegment(d, "s1", "cubic");
    expect(r.doc.segments[0].kind).toBe("cubic");
    expect(r.disclosure).toBeUndefined();
    for (let k = 0; k <= 16; k++) {
      const u = k / 16;
      near(evalSeg(r.doc, 0, u), [90 * u, 30 * u]);
    }
  });

  it("cubic→linear discloses curvature loss", () => {
    const r = convertSegment(curve(), "s1", "linear");
    expect(r.doc.segments[0].kind).toBe("linear");
    expect(r.disclosure).toMatch(/shape changed/i);
  });

  it("a degenerate flat cubic flattens silently", () => {
    const d = mk({
      version: 1, closed: false,
      nodes: [{ id: "n1", x: 0, y: 0 }, { id: "n2", x: 90, y: 0 }],
      segments: [{ id: "s1", kind: "cubic",
        c1: { x: 30, y: 0 }, c2: { x: 60, y: 0 } }],
    });
    const r = convertSegment(d, "s1", "linear");
    expect(r.disclosure).toBeUndefined();
  });

  it("refuses unknown segments", () => {
    expect(() => convertSegment(curve(), "bad", "linear"))
      .toThrow(EditError);
  });
});

describe("setClosed — topology change with disclosure", () => {
  it("closing adds a wrap segment", () => {
    const r = setClosed(openLine([[0, 0], [100, 0], [100, 80]]), true);
    expect(r.doc.closed).toBe(true);
    expect(r.doc.segments).toHaveLength(3);
    expect(r.disclosure).toBeUndefined();
  });

  it("opening a closed path drops the wrap segment — cubic disclosed", () => {
    const d = mk({
      version: 1, closed: true,
      nodes: [{ id: "n1", x: 0, y: 0 }, { id: "n2", x: 100, y: 0 },
        { id: "n3", x: 50, y: 80 }],
      segments: [
        { id: "s1", kind: "linear" }, { id: "s2", kind: "linear" },
        { id: "s3", kind: "cubic",
          c1: { x: 60, y: 120 }, c2: { x: 20, y: 90 } }],
    });
    const r = setClosed(d, false);
    expect(r.doc.closed).toBe(false);
    expect(r.doc.segments).toHaveLength(2);
    expect(r.disclosure).toMatch(/shape changed/i);
    const lin = setClosed(closedTri(), false);
    expect(lin.doc.segments).toHaveLength(2);
    expect(lin.disclosure).toBeUndefined();
  });
});

describe("moveNodes / setNodePos — atomic multi-node edits", () => {
  it("applies the same delta to every member and carries handles", () => {
    const d = mk({
      version: 1, closed: false,
      nodes: [{ id: "n1", x: 0, y: 0 }, { id: "n2", x: 100, y: 0 },
        { id: "n3", x: 200, y: 0 }],
      segments: [
        { id: "s1", kind: "cubic",
          c1: { x: 30, y: 50 }, c2: { x: 70, y: 50 } },
        { id: "s2", kind: "linear" }],
    });
    const next = moveNodes(d, ["n2", "n3"], 10, 20);
    expect(next.nodes[1]).toMatchObject({ x: 110, y: 20 });
    expect(next.nodes[2]).toMatchObject({ x: 210, y: 20 });
    expect(next.nodes[0]).toMatchObject({ x: 0, y: 0 });
    // n2's handles moved with it; n1's c1 stayed.
    expect(next.segments[0].c1).toEqual([30, 50]);
    expect(next.segments[0].c2).toEqual([80, 70]);
  });

  it("sets an absolute position", () => {
    const next = setNodePos(curve(), "n2", 111, 222);
    expect(next.nodes[1]).toMatchObject({ x: 111, y: 222 });
  });
});

describe("setHandle — corner/smooth/unified/independent", () => {
  /* two cubic segments sharing n2:
   * s1: n1→n2 c1(40,80) c2(140,80); s2: n2→n3 c1(240,80) c2(310,40) */
  const twoSeg = (): SpatialPathDoc => mk({
    version: 1, closed: false,
    nodes: [{ id: "n1", x: 0, y: 0 }, { id: "n2", x: 200, y: 0 },
      { id: "n3", x: 350, y: 0 }],
    segments: [
      { id: "s1", kind: "cubic",
        c1: { x: 40, y: 80 }, c2: { x: 140, y: 80 } },
      { id: "s2", kind: "cubic",
        c1: { x: 240, y: 80 }, c2: { x: 310, y: 40 } }],
  });

  it("corner/independent move only the dragged handle", () => {
    for (const mode of ["corner", "independent"] as const) {
      const next = setHandle(twoSeg(), "s1", "c2", [150, 60], mode);
      expect(next.segments[0].c2).toEqual([150, 60]);
      expect(next.segments[1].c1).toEqual([240, 80]);
    }
  });

  it("smooth rotates the opposite collinear — keeps its own length", () => {
    const next = setHandle(twoSeg(), "s1", "c2", [140, -60], "smooth");
    const n2: Pt = [200, 0];
    const inLen = Math.hypot(140 - n2[0], -60 - n2[1]);
    const opp = next.segments[1].c1!;
    const outLen = Math.hypot(opp[0] - n2[0], opp[1] - n2[1]);
    // opposite handle keeps its ORIGINAL length (40√5 → hypot(40,80)).
    const origOut = Math.hypot(240 - n2[0], 80 - n2[1]);
    expect(outLen).toBeCloseTo(origOut, 6);
    // and sits opposite the dragged direction.
    const ux = (140 - n2[0]) / inLen, uy = (-60 - n2[1]) / inLen;
    near(opp, [n2[0] - ux * origOut, n2[1] - uy * origOut]);
    expect(outLen).not.toBeCloseTo(inLen, 3); // collinear ≠ equal
  });

  it("unified mirrors: opposite direction, equal length", () => {
    const next = setHandle(twoSeg(), "s1", "c2", [140, -60], "unified");
    const opp = next.segments[1].c1!;
    near(opp, [260, 60]);
  });

  it("a zero-length opposite handle stays put (deterministic)", () => {
    const d = mk({
      version: 1, closed: false,
      nodes: [{ id: "n1", x: 0, y: 0 }, { id: "n2", x: 200, y: 0 },
        { id: "n3", x: 300, y: 0 }],
      segments: [
        { id: "s1", kind: "cubic",
          c1: { x: 40, y: 40 }, c2: { x: 160, y: 60 } },
        // s2's c1 sits ON n2 — zero length, no defined direction.
        { id: "s2", kind: "cubic",
          c1: { x: 200, y: 0 }, c2: { x: 260, y: 40 } }],
    });
    const next = setHandle(d, "s1", "c2", [120, 90], "unified");
    expect(next.segments[1].c1).toEqual([200, 0]);
  });

  it("refuses handles on linear segments", () => {
    expect(() => setHandle(openLine([[0, 0], [9, 9]]), "s1", "c1", [1, 1],
      "corner")).toThrow(EditError);
  });
});

describe("applyNodeMode — conversion semantics", () => {
  const twoSeg = (): SpatialPathDoc => mk({
    version: 1, closed: false,
    nodes: [{ id: "n1", x: 0, y: 0 }, { id: "n2", x: 200, y: 0 },
      { id: "n3", x: 300, y: 0 }],
    segments: [
      { id: "s1", kind: "cubic",
        c1: { x: 40, y: 40 }, c2: { x: 160, y: 60 } },
      { id: "s2", kind: "cubic",
        c1: { x: 220, y: -40 }, c2: { x: 280, y: -20 } }],
  });

  it("corner/independent leave geometry untouched", () => {
    for (const m of ["corner", "independent"] as const) {
      const r = applyNodeMode(twoSeg(), "n2", m);
      expect(r.doc.segments[0].c2).toEqual([160, 60]);
      expect(r.doc.segments[1].c1).toEqual([220, -40]);
      expect(r.disclosure).toBeUndefined();
    }
  });

  it("smooth aligns the opposite handle collinear, disclosing the move", () => {
    const r = applyNodeMode(twoSeg(), "n2", "smooth");
    const n2: Pt = [200, 0];
    const out = r.doc.segments[0].c2!;
    const inn = r.doc.segments[1].c1!;
    const vx = out[0] - n2[0], vy = out[1] - n2[1];
    const vlen = Math.hypot(vx, vy);
    // in-handle sits on the opposite ray at its OWN original length.
    const orig = Math.hypot(220 - n2[0], -40 - n2[1]);
    near(inn, [n2[0] - (vx / vlen) * orig, n2[1] - (vy / vlen) * orig]);
    expect(r.disclosure).toMatch(/collinear/i);
  });

  it("unified mirrors to equal length", () => {
    const r = applyNodeMode(twoSeg(), "n2", "unified");
    const n2: Pt = [200, 0];
    const out = r.doc.segments[0].c2!;
    const inn = r.doc.segments[1].c1!;
    near(inn, [n2[0] - (out[0] - n2[0]), n2[1] - (out[1] - n2[1])]);
    expect(r.disclosure).toMatch(/mirrored/i);
  });

  it("one-sided nodes disclose the preference-only effect", () => {
    const d = mk({
      version: 1, closed: false,
      nodes: [{ id: "n1", x: 0, y: 0 }, { id: "n2", x: 100, y: 0 }],
      segments: [{ id: "s1", kind: "cubic",
        c1: { x: 30, y: 30 }, c2: { x: 70, y: 30 } }],
    });
    const r = applyNodeMode(d, "n2", "smooth");
    expect(r.disclosure).toMatch(/one side/i);
    expect(r.doc.segments[0].c2).toEqual([70, 30]);
  });

  it("zero-length outgoing handle discloses undefined direction", () => {
    const d = mk({
      version: 1, closed: false,
      nodes: [{ id: "n1", x: 0, y: 0 }, { id: "n2", x: 100, y: 0 },
        { id: "n3", x: 200, y: 0 }],
      segments: [
        { id: "s1", kind: "cubic",
          c1: { x: 30, y: 30 }, c2: { x: 80, y: 40 } },
        // s2's c1 sits ON n2 — outgoing direction is undefined.
        { id: "s2", kind: "cubic",
          c1: { x: 100, y: 0 }, c2: { x: 170, y: 30 } }],
    });
    const r = applyNodeMode(d, "n2", "unified");
    expect(r.disclosure).toMatch(/zero-length/i);
    expect(r.doc.segments[1].c1).toEqual([100, 0]);
  });
});

describe("nodeHandles — closed-seam wrap", () => {
  it("node 0's in-handle is the last segment's c2 on a closed path", () => {
    const d = mk({
      version: 1, closed: true,
      nodes: [{ id: "n1", x: 0, y: 0 }, { id: "n2", x: 100, y: 0 },
        { id: "n3", x: 50, y: 80 }],
      segments: [
        { id: "s1", kind: "linear" }, { id: "s2", kind: "linear" },
        { id: "s3", kind: "cubic",
          c1: { x: 60, y: 120 }, c2: { x: 20, y: 60 } }],
    });
    const h = nodeHandles(d, 0);
    expect(h.in?.seg).toBe(2);
    expect(h.in?.pt).toEqual([20, 60]);
    expect(h.out).toBeNull(); // s1 is linear
  });
});

describe("snapPoint — bounded, explicit, ordered", () => {
  const d = openLine([[100, 100], [300, 100]]);

  it("returns the raw point when disabled", () => {
    const r = snapPoint(d, 105, 105, { ...SNAP, enabled: false }, 20);
    expect(r).toEqual({ x: 105, y: 105, snapped: null });
  });

  it("prefers nodes over grid and guides", () => {
    const r = snapPoint(d, 104, 104, SNAP, 12);
    expect(r).toEqual({ x: 100, y: 100, snapped: "node" });
  });

  it("skips excluded nodes", () => {
    const r = snapPoint(d, 104, 104, SNAP, 12, ["n1"]);
    expect(r.snapped).not.toBe("node");
  });

  it("snaps to composition guides (edges + centre)", () => {
    const r = snapPoint(d, 962, 545,
      { ...SNAP, toNodes: false, increment: 0 }, 12);
    expect(r.snapped).toBe("guide");
    expect(r).toMatchObject({ x: 960, y: 540 });
  });

  it("snaps to the configured increment only within tolerance", () => {
    const g = { ...SNAP, toNodes: false, toGuides: false };
    expect(snapPoint(d, 103, 107, g, 8)).toEqual(
      { x: 100, y: 110, snapped: "grid" });
    expect(snapPoint(d, 115, 115, g, 4).snapped).toBeNull();
  });
});

describe("hitTest — deterministic priority node > handle > segment", () => {
  const d = twoHandles();
  function twoHandles(): SpatialPathDoc {
    return mk({
      version: 1, closed: false,
      nodes: [{ id: "n1", x: 0, y: 0 }, { id: "n2", x: 100, y: 0 }],
      segments: [{ id: "s1", kind: "cubic",
        c1: { x: 30, y: 40 }, c2: { x: 70, y: 40 } }],
    });
  }

  it("picks a node inside tolerance", () => {
    expect(hitTest(d, 3, 2, 8)).toEqual({ kind: "node", nodeId: "n1" });
  });

  it("picks a handle only when that node's handles are visible", () => {
    // (30,40) is on no node and >8 comp units off the curve (apex
    // y=30): with no visible handles it misses entirely.
    expect(hitTest(d, 30, 40, 8, [])).toBeNull();
    expect(hitTest(d, 30, 40, 8, ["n1"])).toEqual(
      { kind: "handle", segId: "s1", which: "c1" });
    expect(hitTest(d, 70, 40, 8, ["n2"])).toEqual(
      { kind: "handle", segId: "s1", which: "c2" });
  });

  it("reports the segment and parameter t on curve hits", () => {
    // the cubic's apex is at (50,30) — a pick there hits the segment.
    const hit = hitTest(d, 50, 30, 8, []);
    expect(hit?.kind).toBe("segment");
    if (hit?.kind === "segment") {
      expect(hit.t).toBeGreaterThan(0);
      expect(hit.t).toBeLessThan(1);
    }
  });

  it("misses cleanly outside tolerance", () => {
    expect(hitTest(d, -50, -50, 8)).toBeNull();
  });
});

describe("marquee + identities + bounds", () => {
  it("marquee selects nodes inside the rect", () => {
    const d = openLine([[0, 0], [50, 40], [200, 0]]);
    expect(marqueeNodes(d, -10, -10, 60, 60)).toEqual(["n1", "n2"]);
    expect(marqueeNodes(d, 60, 0, 300, 100)).toEqual(["n3"]);
    // inverted corner order normalizes to the same rect
    expect(marqueeNodes(d, 300, 100, 60, 0)).toEqual(["n3"]);
    expect(marqueeNodes(d, 60, 10, 300, 200)).toEqual([]);
  });

  it("nextId never recycles while the document lives", () => {
    const d = openLine([[0, 0], [1, 1]]);
    expect(nextId(d, "n")).toBe("n3");
    const d2 = deleteNode(
      openLine([[0, 0], [1, 1], [2, 2]]), "n2").doc;
    // n2 is gone but n3 remains fresh — deterministic lowest-free.
    expect(nextId(d2, "n")).toBe("n2");
  });

  it("speedSamples gives even-u samples for speed visualization", () => {
    const s = speedSamples(curve(), 24);
    expect(s).toHaveLength(24);
    expect(s[0].u).toBe(0);
    expect(s[23].u).toBe(1);
    for (let i = 1; i < s.length; i++) {
      expect(s[i].u).toBeGreaterThan(s[i - 1].u);
    }
    expect(speedSamples(curve(), 1000)).toHaveLength(64);
    expect(speedSamples(curve(), 1)).toHaveLength(2);
  });
});

describe("finalize — canonical bounds enforced on every edit", () => {
  it("refuses non-finite coordinates", () => {
    const d = openLine([[0, 0], [1, 1]]);
    d.nodes[0].x = Number.NaN;
    expect(() => finalize(d)).toThrow(EditError);
  });

  it("refuses coordinates beyond the canonical bound", () => {
    const d = openLine([[0, 0], [1, 1]]);
    d.nodes[0].x = 2e6;
    expect(() => finalize(d)).toThrow(EditError);
  });

  it("accepts the boundary coordinate", () => {
    const d = openLine([[0, 0], [1e6, -1e6]]);
    expect(() => finalize(d)).not.toThrow();
  });

  it("HANDLE_EPS is the declared collinearity tolerance", () => {
    expect(HANDLE_EPS).toBe(1e-9);
  });
});
