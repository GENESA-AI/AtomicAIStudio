// AVEP-3-I2 — path templates: built-in spatialtemplate/v1 recipes
// (entrance/exit/curved entrance/arc/s-curve/orbit/sweep) produce
// canonical spatialpath/v1 geometry; user-template capture
// normalizes to a unit box; instantiation produces INDEPENDENT
// identities and adapted placement — never an implicit replacement.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SpatialPathGeometry } from "../../../../api/types";
import { parsePathGeometry, pathLength, type Pt } from "../spatialEval";
import {
  BUILTIN_IDS, BUILTINS, builtinGeometry, discardLegacyTemplate,
  instantiateTemplate, legacyToDoc, loadLegacyTemplates,
  loadNodeModes, normalizeTemplate, pruneNodeModes, saveNodeModes,
  TEMPLATE_CONTRACT, validateGeometry,
} from "./pathTemplates";

const COMP = { compW: 1920, compH: 1080 };

describe("built-in templates — valid canonical geometry", () => {
  it("every built-in produces a parseable spatialpath/v1 doc", () => {
    for (const id of BUILTIN_IDS) {
      const g = builtinGeometry(id,
        { direction: "left", ...COMP });
      const d = parsePathGeometry(g); // canonical parser is the gate
      expect(d.nodes.length).toBeGreaterThanOrEqual(2);
      expect(d.segments.length).toBeGreaterThanOrEqual(1);
      expect(g.version).toBe(1);
      expect(pathLength(d)).toBeGreaterThan(0);
    }
  });

  it("all seven documented recipes exist with labels + summaries", () => {
    expect(BUILTINS.map((b) => b.id).sort()).toEqual(
      [...BUILTIN_IDS].sort());
    for (const b of BUILTINS) {
      expect(b.label.length).toBeGreaterThanOrEqual(3);
      expect(b.summary.length).toBeGreaterThan(10);
    }
  });

  it("entrance starts off-edge (opposite the travel heading)", () => {
    // direction is the TRAVEL heading — 'right' enters from the left
    // edge; 'left' enters from the right edge.
    const d = parsePathGeometry(builtinGeometry("entrance",
      { direction: "right", ...COMP }));
    expect(d.nodes[0].x).toBeLessThan(0);       // off the left edge
    expect(d.nodes[1].x).toBeCloseTo(960);
    expect(d.nodes[1].y).toBeCloseTo(540);
    const mirror = parsePathGeometry(builtinGeometry("entrance",
      { direction: "left", ...COMP }));
    expect(mirror.nodes[0].x).toBeGreaterThan(1920);
  });

  it("exit reverses — centre to off-edge in the direction given", () => {
    const d = parsePathGeometry(builtinGeometry("exit",
      { direction: "right", ...COMP }));
    expect(d.nodes[0].x).toBeCloseTo(960);
    expect(d.nodes[1].x).toBeGreaterThan(1920); // off the right edge
  });

  it("orbit is a closed loop centred on the composition", () => {
    const d = parsePathGeometry(builtinGeometry("orbit",
      { direction: "left", ...COMP }));
    expect(d.closed).toBe(true);
    const xs = d.nodes.map((n) => n.x), ys = d.nodes.map((n) => n.y);
    expect((Math.min(...xs) + Math.max(...xs)) / 2).toBeCloseTo(960, 0);
    expect((Math.min(...ys) + Math.max(...ys)) / 2).toBeCloseTo(540, 0);
  });

  it("sweep traverses horizontally for left/right directions", () => {
    const d = parsePathGeometry(builtinGeometry("sweep",
      { direction: "left", ...COMP }));
    const xs = d.nodes.map((n) => n.x);
    expect(Math.max(...xs) - Math.min(...xs))
      .toBeGreaterThan(COMP.compW * 0.5);
  });
});

describe("user-template capture — spatialtemplate/v1", () => {
  const src = (): ReturnType<typeof parsePathGeometry> =>
    parsePathGeometry({
      version: 1, closed: false,
      nodes: [{ id: "n1", x: 100, y: 200 }, { id: "n2", x: 300, y: 200 },
        { id: "n3", x: 300, y: 400 }],
      segments: [
        { id: "s1", kind: "cubic",
          c1: { x: 150, y: 340 }, c2: { x: 250, y: 340 } },
        { id: "s2", kind: "linear" }],
    } satisfies SpatialPathGeometry);

  it("normalizes geometry into a unit box, longest side = 1", () => {
    const t = normalizeTemplate(src(), "hook", "path-9");
    expect(t.version).toBe(1);              // spatialtemplate/v1 doc
    expect(t.name).toBe("hook");
    expect(t.created_from).toBe("path-9");   // provenance only
    const xs = t.nodes.map((n) => n.x), ys = t.nodes.map((n) => n.y);
    expect(Math.min(...xs)).toBeCloseTo(0);
    expect(Math.max(...xs)).toBeCloseTo(1);  // longest side scaled to 1
    for (const n of t.nodes) {
      expect(n.x).toBeGreaterThanOrEqual(0);
      expect(n.x).toBeLessThanOrEqual(1);
      expect(n.y).toBeGreaterThanOrEqual(0);
      expect(n.y).toBeLessThanOrEqual(1);
    }
  });

  it("instantiation maps into the target box with fresh ids", () => {
    const t = normalizeTemplate(src(), "hook", "path-9");
    const g = instantiateTemplate(t, { x: 500, y: 100, w: 400, h: 200 });
    const d = parsePathGeometry(g);
    // corner of the box + scaled extents
    const xs = d.nodes.map((n) => n.x);
    expect(Math.min(...xs)).toBeCloseTo(500);
    expect(Math.max(...xs)).toBeCloseTo(900);
    // template carries no node/segment ids — fresh identities issued
    expect(d.nodes[0].id).toBe("n1");
    expect(d.segments[0].id).toBe("s1");
    expect(d.segments[0].kind).toBe("cubic");
    expect(d.closed).toBe(false);
  });

  it("flip mirrors the shape into the box", () => {
    const t = normalizeTemplate(src(), "hook", "p");
    const a = instantiateTemplate(t, { x: 0, y: 0, w: 200, h: 100 });
    const b = instantiateTemplate(t, { x: 0, y: 0, w: 200, h: 100 },
      { x: true });
    const ad = parsePathGeometry(a), bd = parsePathGeometry(b);
    expect(bd.nodes[0].x).toBeCloseTo(200 - ad.nodes[0].x);
    expect(bd.nodes[0].y).toBeCloseTo(ad.nodes[0].y);
  });

  it("the source document is never mutated by capture", () => {
    const d = src();
    const before = JSON.stringify(d);
    normalizeTemplate(d, "x", "p1");
    expect(JSON.stringify(d)).toBe(before);
  });
});

describe("legacy localStorage templates — read/discard only, never "
  + "silently migrated or lost", () => {
  /* happy-dom here exposes no Storage — stub a real-shaped one so the
   * production localStorage code path is exercised as-is. Durable
   * template rows live in the backend (spatial.template.* commands);
   * this suite only covers the pre-R01 residue the editor surfaces. */
  const mem = new Map<string, string>();
  beforeEach(() => {
    mem.clear();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => { mem.set(k, String(v)); },
      removeItem: (k: string) => { mem.delete(k); },
      clear: () => mem.clear(),
    });
  });

  const tpl = (name: string) => ({
    version: TEMPLATE_CONTRACT, name, created_from: "p1",
    closed: false, nodes: [{ x: 0, y: 0 }, { x: 1, y: 0 }],
    segments: [{ kind: "linear" as const }],
  });

  it("reads legacy captures per project and drops foreign rows", () => {
    localStorage.setItem("avep3i2.spatial.templates.p1",
      JSON.stringify([tpl("ok"), { version: "other/v9", name: "bad" },
        { version: TEMPLATE_CONTRACT }]));        // nameless — dropped
    expect(loadLegacyTemplates("p1").map((t) => t.name)).toEqual(["ok"]);
    expect(loadLegacyTemplates("p2")).toEqual([]);
  });

  it("legacyToDoc produces the backend spatialtemplate/v1 document",
    () => {
      const d = legacyToDoc(tpl("keep"));
      expect(d.version).toBe(1);
      expect(d.name).toBe("keep");
      expect(d.created_from).toBe("p1");
      expect(d.nodes).toEqual([{ x: 0, y: 0 }, { x: 1, y: 0 }]);
      expect(d.segments).toEqual([{ kind: "linear" }]);
    });

  it("discard removes one entry; discarding the last clears the key",
    () => {
      localStorage.setItem("avep3i2.spatial.templates.p1",
        JSON.stringify([tpl("a"), tpl("b")]));
      discardLegacyTemplate("p1", "a");
      expect(loadLegacyTemplates("p1").map((t) => t.name))
        .toEqual(["b"]);
      discardLegacyTemplate("p1", "b");
      expect(mem.has("avep3i2.spatial.templates.p1")).toBe(false);
    });

  it("discard-all removes the whole legacy key", () => {
    localStorage.setItem("avep3i2.spatial.templates.p1",
      JSON.stringify([tpl("a"), tpl("b")]));
    discardLegacyTemplate("p1");
    expect(loadLegacyTemplates("p1")).toEqual([]);
    expect(mem.has("avep3i2.spatial.templates.p1")).toBe(false);
  });

  it("node modes persist per path and disclose as preference", () => {
    saveNodeModes("path1", { n1: "smooth", n2: "corner" });
    expect(loadNodeModes("path1")).toEqual(
      { n1: "smooth", n2: "corner" });
    expect(loadNodeModes("other")).toEqual({});
  });

  it("pruneNodeModes drops entries for nodes absent from the doc — " +
    "stale metadata never attaches to a recycled id", () => {
    const doc = parsePathGeometry({
      version: 1, closed: false,
      nodes: [{ id: "n1", x: 0, y: 0 }, { id: "n3", x: 5, y: 5 }],
      segments: [{ id: "s1", kind: "linear" }],
    });
    // n3's mode belongs to a deleted node that reused the same id —
    // the new n3 must not inherit it.
    const pruned = pruneNodeModes(doc,
      { n1: "smooth", n2: "unified" });
    expect(pruned).toEqual({ n1: "smooth" });
    // clean maps pass through identity (no churn)
    const clean = { n1: "smooth", n3: "independent" } as const;
    expect(pruneNodeModes(doc, clean as never)).toBe(clean);
    // a doc-load prune fixes persisted residue too
    saveNodeModes("p", { n1: "smooth", ghost: "unified" });
    const m = pruneNodeModes(doc, loadNodeModes("p"));
    saveNodeModes("p", m);
    expect(loadNodeModes("p")).toEqual({ n1: "smooth" });
  });
});

describe("validateGeometry — canonical gate on emitted docs", () => {
  it("rejects geometry the engine would refuse", () => {
    expect(() => validateGeometry({
      version: 1, closed: false,
      nodes: [{ id: "n1", x: 0, y: 0 }],      // 1 node — too few
      segments: [],
    })).toThrow();
    expect(() => validateGeometry({
      version: 1, closed: false,
      nodes: [{ id: "n1", x: 0, y: 0 },
        { id: "n2", x: 2e6, y: 0 }],           // beyond COORD_ABS_MAX
      segments: [{ id: "s1", kind: "linear" }],
    })).toThrow();
  });
});
