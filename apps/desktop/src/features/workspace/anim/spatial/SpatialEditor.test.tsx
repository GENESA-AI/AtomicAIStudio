// AVEP-3-I2 — editor interaction surface (DOM-level, happy-dom —
// disclosed: real-browser automation is not part of this suite):
// drawing gestures, node/handle drags, one bounded governed commit
// per completed gesture, Escape cancellation, marquee + multi-select,
// snapping, inspector numeric entry, node modes, templates and the
// progress lane — every commit pinned by expected_path_revision.
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  act, cleanup, fireEvent, render, screen, waitFor,
} from "@testing-library/react";
import { createElement } from "react";
import type {
  SpatialPathRow, TimelineClip, TimelineDetail,
} from "../../../../api/types";
import type { SpatialPathGeometry } from "../../../../api/types";

/* ── governed-bridge mock — commits are captured, not sent ───────── */

const tplRows: Record<string, unknown>[] = [];
const commitSpatial = vi.fn(
  (_pid: string, type: string, payload: Record<string, unknown>) => {
    // Mirror the backend: a governed create lands a durable row the
    // next listSpatialTemplates call returns.
    if (type === "spatial.template.create") {
      tplRows.push({
        id: `tpl-${tplRows.length + 1}`, scope: "project",
        name: payload.name, description: null, schema_version: 1,
        contract: "spatialtemplate/v1", template: payload.template,
        provenance: {}, revision: 1,
        created_at: "t", updated_at: "t" });
    }
    if (type === "spatial.template.delete") {
      const i = tplRows.findIndex((r) => r.id === payload.template_id);
      if (i >= 0) tplRows.splice(i, 1);
    }
    return Promise.resolve({});
  });
const previewSpatial = vi.fn(() => Promise.resolve({}));
vi.mock("../spatialBridge", async (importActual) => {
  const real = await importActual<
    typeof import("../spatialBridge")>();
  return {
    ...real,
    commitSpatial: (...a: unknown[]) =>
      commitSpatial(a[0] as string, a[1] as string,
        a[2] as Record<string, unknown>),
    previewSpatial: (...a: unknown[]) => previewSpatial(...a),
  };
});

/* ── api client mock — the template list endpoint is read-only ───── */

vi.mock("../../../../api/client", async (importActual) => {
  const real = await importActual<
    typeof import("../../../../api/client")>();
  return {
    ...real,
    listSpatialTemplates: () =>
      Promise.resolve(tplRows.map((r) => ({ ...r }))),
  };
});

/* ── store mock ──────────────────────────────────────────────────── */

vi.mock("../../../../stores/appStore", () => ({
  useApp: (sel: (s: unknown) => unknown) => sel({
    currentProjectId: "p1",
    currentProject: () => ({
      id: "p1", revision: 7, width: 1920, height: 1080 }),
    pendingEdit: null,
  }),
}));
import { useApp } from "../../../../stores/appStore";
(useApp as unknown as { getState: () => unknown }).getState = () => ({
  currentProject: () => ({ id: "p1", revision: 7 }),
});

import { SpatialEditor } from "./SpatialEditor";

/* ── fixtures ────────────────────────────────────────────────────── */

const GEOMETRY: SpatialPathGeometry = {
  version: 1, closed: false,
  nodes: [
    { id: "n1", x: 0, y: 0 },
    { id: "n2", x: 300, y: 0 },
    { id: "n3", x: 600, y: 300 }],
  segments: [
    { id: "s1", kind: "cubic", c1: { x: 50, y: 80 }, c2: { x: 200, y: 80 } },
    { id: "s2", kind: "cubic", c1: { x: 350, y: 120 }, c2: { x: 500, y: 280 } }],
};

const PATH: SpatialPathRow = {
  id: "path-1", name: "motion", contract: "spatialpath/v1",
  closed: false, geometry: GEOMETRY, revision: 3,
  created_at: "t", updated_at: "t",
};

const CLIP = (bound: boolean): TimelineClip => ({
  id: "clip-abc123", project_id: "p1", timeline_id: "t1",
  track_id: "tr1", start_frames: 0, position: 0,
  source_asset_id: "a", source_version_id: "v", source_sha256: "s",
  in_frame: 0, out_frame: 96, src_frames: 96,
  src_fps_num: 24, src_fps_den: 1, src_duration_s: 4,
  src_has_audio: false, gain_db: 0,
  fade_in_units: 0, fade_in_curve: "linear",
  fade_out_units: 0, fade_out_curve: "linear",
  automation_json: "[]", automation_interp: "linear",
  spatial: bound ? {
    version: 1,
    binding: {
      version: 1, id: "b1", clip_id: "clip-abc123", path_id: "path-1",
      enabled: true, mode: "parametric", direction: "forward",
      orientation: "tangent", orientation_offset_deg: 0,
      time_domain: "clip_local", origin_tl_frames: 0,
      static_progress: null, revision: 2,
      keys: [
        { id: "pk1", frame: 0, value: 0, interp: "linear" },
        { id: "pk2", frame: 96, value: 1, interp: "linear" }],
    },
  } : { version: 1, binding: null },
}) as TimelineClip;

const DETAIL = (clip: TimelineClip): TimelineDetail => ({
  id: "t1", project_id: "p1", name: "tl", description: "",
  fps_num: 24, fps_den: 1, status: "active", revision: 5,
  clips: [clip], tracks: [], crossfades: [],
  total_duration_s: 4, undo_label: null, redo_label: null,
  created_at: "t", updated_at: "t",
} as unknown as TimelineDetail);

/* ── coordinate mapping (rect stubbed to 640×360 → comp scale 1/3) ── */

const S = 1 / 3;
const sx = (x: number) => (x - 960) * S + 320;
const sy = (y: number) => (y - 540) * S + 180;
const pt = (x: number, y: number) =>
  ({ clientX: sx(x), clientY: sy(y), pointerId: 1 });

const mem = new Map<string, string>();

const mount = (bound: boolean, clipLocal = 12) => {
  const clip = CLIP(bound);
  const onChanged = vi.fn(() => Promise.resolve());
  render(createElement(SpatialEditor, {
    path: PATH, clip, detail: DETAIL(clip), clipLocal,
    busy: false, onChanged }));
  return { onChanged };
};

const canvas = () => screen.getByTestId("spatial-canvas");

beforeEach(() => {
  commitSpatial.mockClear();
  previewSpatial.mockClear();
  tplRows.length = 0;
  mem.clear();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => { mem.set(k, String(v)); },
    removeItem: (k: string) => { mem.delete(k); },
    clear: () => mem.clear(),
  });
  vi.spyOn(Element.prototype, "getBoundingClientRect")
    .mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 640, bottom: 360,
      width: 640, height: 360, toJSON: () => ({}),
    } as DOMRect);
});

const lastGeometry = (): SpatialPathGeometry => {
  const [, type, payload] = commitSpatial.mock.calls.at(-1)! as
    [string, string, { geometry: SpatialPathGeometry }];
  expect(type).toBe("spatial.path.update");
  return payload.geometry;
};

const lastPayload = () =>
  commitSpatial.mock.calls.at(-1)![2] as Record<string, unknown>;

describe("editing surface", () => {
  it("mounts tools, canvas, status, templates", () => {
    mount(false);
    expect(screen.getByTestId("spatial-editor")).toBeTruthy();
    for (const t of ["select", "draw_open", "draw_closed", "pan"]) {
      expect(screen.getByTestId(`tool-${t}`)).toBeTruthy();
    }
    expect(screen.getByTestId("spatial-canvas")).toBeTruthy();
    expect(screen.getByTestId("canvas-status")).toBeTruthy();
    expect(screen.getByTestId("tpl-entrance")).toBeTruthy();
    expect(screen.queryByTestId("progress-lane")).toBeNull();
    cleanup();
  });
});

describe("selection + inspector", () => {
  it("click selects a node; numeric inspector edits commit once", async () => {
    mount(false);
    fireEvent.pointerDown(canvas(), pt(0, 0));
    fireEvent.pointerUp(canvas(), pt(0, 0));
    const xInput = await screen.findByLabelText("Node x");
    expect((xInput as HTMLInputElement).value).toBe("0");
    fireEvent.change(xInput, { target: { value: "500" } });
    fireEvent.blur(xInput);
    await waitFor(() => expect(commitSpatial).toHaveBeenCalledTimes(1));
    const g = lastGeometry();
    expect(g.nodes[0]).toMatchObject({ id: "n1", x: 500, y: 0 });
    expect(lastPayload().expected_path_revision).toBe(3);
    cleanup();
  });

  it("ctrl+click builds a multi-selection; one nudge commits once", async () => {
    mount(false);
    const c = canvas();
    fireEvent.pointerDown(c, pt(0, 0));
    fireEvent.pointerUp(c, pt(0, 0));
    fireEvent.pointerDown(c, { ...pt(300, 0), ctrlKey: true });
    fireEvent.pointerUp(c, { ...pt(300, 0), ctrlKey: true });
    fireEvent.keyDown(screen.getByTestId("spatial-editor"),
      { key: "ArrowRight" });
    await waitFor(() => expect(commitSpatial).toHaveBeenCalledTimes(1));
    const g = lastGeometry();
    // snap increment 10 → both selected nodes move +10 together
    expect(g.nodes[0]).toMatchObject({ x: 10, y: 0 });
    expect(g.nodes[1]).toMatchObject({ x: 310, y: 0 });
    expect(g.nodes[2]).toMatchObject({ x: 600, y: 300 });
    cleanup();
  });

  it("marquee selects nodes in the dragged rect", async () => {
    mount(false);
    const c = canvas();
    // drag a rect covering comp (-100,-100)…(700,700) — all nodes
    fireEvent.pointerDown(c, pt(-100, -100));
    fireEvent.pointerMove(c, pt(700, 700));
    fireEvent.pointerUp(c, pt(700, 700));
    await waitFor(() =>
      expect(screen.getByTestId("handle-s1-c1")).toBeTruthy());
    expect(commitSpatial).not.toHaveBeenCalled();
    cleanup();
  });
});

describe("gesture → exactly one governed commit", () => {
  it("node drag stages a ghost and commits once on release", async () => {
    mount(false);
    const c = canvas();
    fireEvent.pointerDown(c, pt(0, 0));
    fireEvent.pointerMove(c, pt(40, 60));
    fireEvent.pointerMove(c, pt(80, 120));   // transient only
    expect(commitSpatial).not.toHaveBeenCalled();
    fireEvent.pointerUp(c, pt(80, 120));
    await waitFor(() => expect(commitSpatial).toHaveBeenCalledTimes(1));
    const g = lastGeometry();
    expect(g.nodes[0]).toMatchObject({ id: "n1" });
    expect(g.nodes[0].x).toBeCloseTo(80, 0);
    expect(g.nodes[0].y).toBeCloseTo(120, 0);
    cleanup();
  });

  it("Escape during a drag cancels — no commit", async () => {
    mount(false);
    const c = canvas();
    fireEvent.pointerDown(c, pt(0, 0));
    fireEvent.pointerMove(c, pt(40, 60));
    fireEvent.keyDown(screen.getByTestId("spatial-editor"),
      { key: "Escape" });
    fireEvent.pointerUp(c, pt(80, 120));
    await new Promise((r) => setTimeout(r, 10));
    expect(commitSpatial).not.toHaveBeenCalled();
    cleanup();
  });

  it("handle drag applies node mode semantics", async () => {
    mount(false);
    const c = canvas();
    // select n2 so its handles show, then drag s2.c1 (n2's out-handle)
    fireEvent.pointerDown(c, pt(300, 0));
    fireEvent.pointerUp(c, pt(300, 0));
    await screen.findByTestId("handle-s2-c1");
    fireEvent.pointerDown(c, pt(350, 120));
    fireEvent.pointerMove(c, pt(390, 160));
    fireEvent.pointerUp(c, pt(390, 160));
    await waitFor(() => expect(commitSpatial).toHaveBeenCalledTimes(1));
    const g = lastGeometry();
    expect(g.segments[1].c1!.x).toBeCloseTo(390, 0);
    expect(g.segments[1].c1!.y).toBeCloseTo(160, 0);
    cleanup();
  });
});

describe("topology + disclosures", () => {
  it("alt-click inserts a node at the picked parameter", async () => {
    mount(false);
    const c = canvas();
    // s1 midpoint ≈ comp (131.25,60); alt = insert
    fireEvent.pointerDown(c, { ...pt(131.25, 60), altKey: true });
    await waitFor(() => expect(commitSpatial).toHaveBeenCalledTimes(1));
    const g = lastGeometry();
    expect(g.nodes).toHaveLength(4);
    expect(g.segments).toHaveLength(3);
    cleanup();
  });

  it("Delete commits a merged span with a shape-change disclosure", async () => {
    mount(false);
    const c = canvas();
    fireEvent.pointerDown(c, pt(300, 0));
    fireEvent.pointerUp(c, pt(300, 0));
    fireEvent.keyDown(screen.getByTestId("spatial-editor"),
      { key: "Delete" });
    await waitFor(() => expect(commitSpatial).toHaveBeenCalledTimes(1));
    const g = lastGeometry();
    expect(g.nodes).toHaveLength(2);
    expect(g.segments).toHaveLength(1);
    await waitFor(() => expect(
      screen.getByTestId("editor-note").textContent)
      .toMatch(/shape changed|shortened/i));
    cleanup();
  });

  it("segment kind + path topology selects disclose conversions", async () => {
    mount(false);
    const c = canvas();
    // click s1 mid → segment selected → convert linear → cubic
    fireEvent.pointerDown(c, pt(131.25, 60));
    fireEvent.pointerUp(c, pt(131.25, 60));
    const kind = await screen.findByLabelText("Segment kind");
    fireEvent.change(kind, { target: { value: "linear" } });
    await waitFor(() => expect(commitSpatial).toHaveBeenCalledTimes(1));
    expect(lastGeometry().segments[0].kind).toBe("linear");
    await waitFor(() => expect(
      screen.getByTestId("editor-note").textContent)
      .toMatch(/shape changed|flattened/i));
    cleanup();
  });
});

describe("drawing tools", () => {
  it("two clicks + finish commits a new open geometry", async () => {
    mount(false);
    fireEvent.click(screen.getByTestId("tool-draw_open"));
    const c = canvas();
    fireEvent.pointerDown(c, pt(100, 100));
    fireEvent.pointerUp(c, pt(100, 100));
    fireEvent.pointerDown(c, pt(400, 400));
    fireEvent.pointerUp(c, pt(400, 400));
    fireEvent.click(screen.getByTestId("draw-finish"));
    await waitFor(() => expect(commitSpatial).toHaveBeenCalledTimes(1));
    const g = lastGeometry();
    expect(g.nodes).toHaveLength(2);
    expect(g.nodes[0]).toMatchObject({ x: 100, y: 100 });
    expect(g.nodes[1]).toMatchObject({ x: 400, y: 400 });
    expect(g.segments[0].kind).toBe("linear");
    expect(g.closed).toBe(false);
    cleanup();
  });

  it("cancel drops the draft — nothing committed", async () => {
    mount(false);
    fireEvent.click(screen.getByTestId("tool-draw_open"));
    const c = canvas();
    fireEvent.pointerDown(c, pt(100, 100));
    fireEvent.pointerUp(c, pt(100, 100));
    expect(screen.getByTestId("draw-status")).toBeTruthy();
    fireEvent.click(screen.getByTestId("draw-cancel"));
    expect(screen.queryByTestId("draw-status")).toBeNull();
    await new Promise((r) => setTimeout(r, 10));
    expect(commitSpatial).not.toHaveBeenCalled();
    cleanup();
  });

  it("closed draw requires ≥3 nodes", async () => {
    mount(false);
    fireEvent.click(screen.getByTestId("tool-draw_closed"));
    const c = canvas();
    for (const p of [[100, 100], [400, 100], [250, 400]]) {
      fireEvent.pointerDown(c, pt(p[0], p[1]));
      fireEvent.pointerUp(c, pt(p[0], p[1]));
    }
    fireEvent.click(screen.getByTestId("draw-finish"));
    await waitFor(() => expect(commitSpatial).toHaveBeenCalledTimes(1));
    const g = lastGeometry();
    expect(g.closed).toBe(true);
    expect(g.segments).toHaveLength(3);
    cleanup();
  });
});

describe("node modes + snapping", () => {
  it("mode select adjusts handles and discloses", async () => {
    mount(false);
    const c = canvas();
    fireEvent.pointerDown(c, pt(300, 0));          // select n2
    fireEvent.pointerUp(c, pt(300, 0));
    const mode = await screen.findByLabelText("Node mode");
    fireEvent.change(mode, { target: { value: "unified" } });
    await waitFor(() => expect(commitSpatial).toHaveBeenCalledTimes(1));
    const g = lastGeometry();
    // unified mirrors s2.c1 across n2: c1=(350,120) → mirror of in
    expect(g.segments[0].c2).toBeTruthy();
    await waitFor(() => expect(
      screen.getByTestId("editor-note").textContent)
      .toMatch(/mirrored|collinear|one side/i));
    cleanup();
  });

  it("grid snap lands the dragged node on the increment", async () => {
    mount(false);
    const c = canvas();
    // snap increment 10; drag n1 to near (93,57) → snaps (90,60)
    fireEvent.pointerDown(c, pt(0, 0));
    fireEvent.pointerMove(c, pt(93, 57));
    fireEvent.pointerUp(c, pt(93, 57));
    await waitFor(() => expect(commitSpatial).toHaveBeenCalledTimes(1));
    const g = lastGeometry();
    expect(g.nodes[0].x % 10).toBe(0);
    expect(g.nodes[0].y % 10).toBe(0);
    cleanup();
  });
});

describe("templates", () => {
  it("built-in click creates a new governed path row", async () => {
    mount(false);
    fireEvent.click(screen.getByTestId("tpl-entrance"));
    await waitFor(() => expect(commitSpatial).toHaveBeenCalledTimes(1));
    const [pid, type, payload] = commitSpatial.mock.calls.at(-1)! as
      [string, string, { name: string; geometry: SpatialPathGeometry }];
    expect(pid).toBe("p1");
    expect(type).toBe("spatial.path.create");
    expect(payload.name).toMatch(/entrance/i);
    expect(payload.geometry.nodes.length).toBeGreaterThanOrEqual(2);
    cleanup();
  });

  it("captures the drawn path as a durable governed template", async () => {
    mount(false);
    fireEvent.change(screen.getByLabelText("Template name"),
      { target: { value: "hook" } });
    fireEvent.click(screen.getByTestId("tpl-capture"));
    await waitFor(() => expect(commitSpatial).toHaveBeenCalledTimes(1));
    const [pid, type, payload] = commitSpatial.mock.calls.at(-1)! as
      [string, string, Record<string, unknown>];
    expect(pid).toBe("p1");
    expect(type).toBe("spatial.template.create");
    expect(payload.name).toBe("hook");
    expect(payload.scope).toBe("project");
    const doc = payload.template as {
      version: number; closed: boolean;
      nodes: { x: number; y: number }[] };
    expect(doc.version).toBe(1);
    expect(doc.nodes.length).toBe(3);
    // the created row is listed for reuse
    expect(await screen.findByTestId("tpl-use-hook")).toBeTruthy();
    cleanup();
  });

  it("deletes a template row through the governed command, revision " +
    "pinned", async () => {
    tplRows.push({
      id: "tpl-9", scope: "project", name: "hook", description: null,
      schema_version: 1, contract: "spatialtemplate/v1",
      template: { version: 1, closed: false,
        nodes: [{ x: 0, y: 0 }, { x: 1, y: 0 }],
        segments: [{ kind: "linear" }] },
      provenance: {}, revision: 4, created_at: "t", updated_at: "t" });
    mount(false);
    expect(await screen.findByTestId("tpl-use-hook")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Delete template hook"));
    await waitFor(() => expect(commitSpatial).toHaveBeenCalledTimes(1));
    const [, type, payload] = commitSpatial.mock.calls.at(-1)! as
      [string, string, Record<string, unknown>];
    expect(type).toBe("spatial.template.delete");
    expect(payload.template_id).toBe("tpl-9");
    expect(payload.expected_template_revision).toBe(4);
    await waitFor(() =>
      expect(screen.queryByTestId("tpl-use-hook")).toBeNull());
    cleanup();
  });

  it("legacy localStorage captures are offered for explicit save, " +
    "not silently migrated", async () => {
    mem.set("avep3i2.spatial.templates.p1", JSON.stringify([{
      version: "spatialtemplate/v1", name: "old", created_from: "p9",
      closed: false, nodes: [{ x: 0, y: 0 }, { x: 1, y: 0 }],
      segments: [{ kind: "linear" }] }]));
    mount(false);
    expect(await screen.findByTestId("tpl-legacy-old")).toBeTruthy();
    expect(screen.queryByTestId("tpl-use-old")).toBeNull();
    fireEvent.click(screen.getByTestId("tpl-legacy-old"));
    await waitFor(() => expect(commitSpatial).toHaveBeenCalledTimes(1));
    const [, type, payload] = commitSpatial.mock.calls.at(-1)! as
      [string, string, Record<string, unknown>];
    expect(type).toBe("spatial.template.create");
    expect(payload.name).toBe("old");
    // saved — the legacy entry is gone and the row is listed
    await waitFor(() =>
      expect(screen.queryByTestId("tpl-legacy-old")).toBeNull());
    expect(await screen.findByTestId("tpl-use-old")).toBeTruthy();
    cleanup();
  });
});

describe("viewport pan — R4 regression (deferred updater)", () => {
  /* QM-R3-F02: the functional setViewport updater read drag.last after
   * it was synchronously mutated — cursor's setState in the same event
   * made the queue non-empty, so the updater deferred and every delta
   * was 0: pan was a deterministic no-op. Regression coverage: a real
   * pointer pan must move the rendered viewport and never commit. */
  it("pan drag remaps the rendered viewport without any commit",
    async () => {
      mount(false);
      const c = canvas();
      const n1 = () => parseFloat(
        screen.getByTestId("node-n1").getAttribute("cx")!);
      const before = n1();
      fireEvent.click(screen.getByTestId("tool-pan"));
      fireEvent.pointerDown(c, pt(0, 0));
      fireEvent.pointerMove(c, pt(15, 30));
      fireEvent.pointerUp(c, pt(15, 30));
      await new Promise((r) => setTimeout(r, 10));
      /* comp drag +15 → viewport.cx −15 → n1's rendered cx shifts
       * +15·(1/3) = +5. The old defect left it byte-identical: the
       * deferred functional updater read d.last after the synchronous
       * mutation, so every delta evaluated to 0. */
      expect(n1() - before).toBeCloseTo(5, 0);
      expect(commitSpatial).not.toHaveBeenCalled();
      cleanup();
    });
});

describe("progress lane — bound clip", () => {
  it("renders keys + playhead and commits progress ops", async () => {
    mount(true);
    expect(screen.getByTestId("progress-lane")).toBeTruthy();
    expect(screen.getByTestId("pkey-pk1")).toBeTruthy();
    expect(screen.getByTestId("progress-playhead")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Progress u"),
      { target: { value: "0.5" } });
    fireEvent.click(screen.getByTestId("pkey-add"));
    await waitFor(() => expect(commitSpatial).toHaveBeenCalledTimes(1));
    const [pid, type, payload] = commitSpatial.mock.calls.at(-1)! as
      [string, string, {
        operations: Record<string, unknown>[] }];
    expect(pid).toBe("p1");
    expect(type).toBe("timeline.spatial.update");
    expect(payload.operations[0]).toMatchObject({
      op: "progress.set", clip_id: "clip-abc123",
      frame: 12, frame_domain: "clip_local", value: 0.5 });
    cleanup();
  });

  it("key select → delete issues progress.delete", async () => {
    mount(true);
    fireEvent.click(screen.getByTestId("pkey-pk1"));
    fireEvent.click(await screen.findByTestId("pkey-del"));
    await waitFor(() => expect(commitSpatial).toHaveBeenCalledTimes(1));
    const payload = lastPayload();
    expect((payload.operations as Record<string, unknown>[])[0])
      .toMatchObject({ op: "progress.delete", key_id: "pk1" });
    cleanup();
  });
});
