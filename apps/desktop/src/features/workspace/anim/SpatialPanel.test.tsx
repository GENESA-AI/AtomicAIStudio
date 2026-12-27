// AVEP-3-I2 QM-R4 — permanent regression for QM-R3-F01: the editor's
// governed commits bump path.revision on the server, but the panel's
// `paths` list was never refetched — every commit after the first
// pinned a stale expected_path_revision and was honestly refused
// (422 revision conflict). Coverage: two successive real gestures must
// carry successive authoritative revisions.
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup, fireEvent, render, screen, waitFor,
} from "@testing-library/react";
import { createElement } from "react";
import type {
  SpatialPathGeometry, SpatialPathRow, TimelineClip,
  TimelineDetail,
} from "../../../api/types";

/* ── mutable rows the "server" owns — refresh() refetches them ──── */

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

const row: SpatialPathRow = {
  id: "path-1", name: "motion", contract: "spatialpath/v1",
  closed: false, geometry: GEOMETRY, revision: 3,
  created_at: "t", updated_at: "t",
};

/* Governed commits bump the authoritative revision — exactly what the
 * real backend does; refresh() must observe it before the next pin. */
const commitSpatial = vi.fn(
  (_pid: string, _type: string, _p: Record<string, unknown>) => {
    row.revision += 1;
    return Promise.resolve({});
  });
const previewSpatial = vi.fn(() => Promise.resolve({}));
vi.mock("./spatialBridge", async (importActual) => {
  const real = await importActual<typeof import("./spatialBridge")>();
  return {
    ...real,
    commitSpatial: (...a: unknown[]) =>
      commitSpatial(a[0] as string, a[1] as string,
        a[2] as Record<string, unknown>),
    previewSpatial: (...a: unknown[]) => previewSpatial(...a),
  };
});

vi.mock("../../../api/client", async (importActual) => {
  const real = await importActual<typeof import("../../../api/client")>();
  return {
    ...real,
    listSpatialPaths: () => Promise.resolve([{ ...row }]),
    listSpatialTemplates: () => Promise.resolve([]),
  };
});

vi.mock("../../../stores/appStore", () => ({
  useApp: (sel: (s: unknown) => unknown) => sel({
    currentProjectId: "p1",
    currentProject: () => ({
      id: "p1", revision: 7, width: 1920, height: 1080 }),
    pendingEdit: null,
  }),
}));
import { useApp } from "../../../stores/appStore";
(useApp as unknown as { getState: () => unknown }).getState = () => ({
  currentProject: () => ({ id: "p1", revision: 7 }),
});

import { SpatialPanel } from "./SpatialPanel";

const CLIP = {
  id: "clip-abc123", project_id: "p1", timeline_id: "t1",
  track_id: "tr1", start_frames: 0, position: 0,
  source_asset_id: "a", source_version_id: "v", source_sha256: "s",
  in_frame: 0, out_frame: 96, src_frames: 96,
  src_fps_num: 24, src_fps_den: 1, src_duration_s: 4,
  src_has_audio: false, gain_db: 0,
  fade_in_units: 0, fade_in_curve: "linear",
  fade_out_units: 0, fade_out_curve: "linear",
  automation_json: "[]", automation_interp: "linear",
  spatial: { version: 1, binding: null },
} as TimelineClip;

const DETAIL = {
  id: "t1", project_id: "p1", name: "tl", description: "",
  fps_num: 24, fps_den: 1, status: "active", revision: 5,
  clips: [CLIP], tracks: [], crossfades: [],
  total_duration_s: 4, undo_label: null, redo_label: null,
  created_at: "t", updated_at: "t",
} as unknown as TimelineDetail;

/* coordinate mapping (rect stubbed to 640×360 → comp scale 1/3) */
const S = 1 / 3;
const sx = (x: number) => (x - 960) * S + 320;
const sy = (y: number) => (y - 540) * S + 180;
const pt = (x: number, y: number) =>
  ({ clientX: sx(x), clientY: sy(y), pointerId: 1 });

const mem = new Map<string, string>();

beforeEach(() => {
  commitSpatial.mockClear();
  previewSpatial.mockClear();
  row.revision = 3;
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

const drag = async (dx: number, dy: number) => {
  const c = screen.getByTestId("spatial-canvas");
  fireEvent.pointerDown(c, pt(0, 0));
  fireEvent.pointerMove(c, pt(dx, dy));
  fireEvent.pointerUp(c, pt(dx, dy));
  await new Promise((r) => setTimeout(r, 10));
};

describe("panel — successive governed edits (R4 regression)", () => {
  it("refetches the path list so the second commit pins the bumped " +
    "revision", async () => {
      const onChanged = vi.fn(() => Promise.resolve());
      render(createElement(SpatialPanel, {
        clip: CLIP, detail: DETAIL, clipLocal: 12,
        busy: false, onChanged }));
      fireEvent.change(await screen.findByLabelText("Spatial path"),
        { target: { value: "path-1" } });
      await screen.findByTestId("spatial-editor");
      /* first gesture → commit pins revision 3 → server bumps to 4 */
      await drag(40, 60);
      await waitFor(() => expect(commitSpatial).toHaveBeenCalledTimes(1));
      expect(commitSpatial.mock.calls[0][2].expected_path_revision)
        .toBe(3);
      /* refresh must have landed before the next gesture's pin — the
       * pre-fix panel kept pinning 3 and was honestly refused. */
      await waitFor(() =>
        expect(screen.getByTestId("spatial-editor")).toBeTruthy());
      await drag(80, 120);
      await waitFor(() => expect(commitSpatial).toHaveBeenCalledTimes(2));
      expect(commitSpatial.mock.calls[1][2].expected_path_revision)
        .toBe(4);
      expect(onChanged).toHaveBeenCalled();
      cleanup();
    });
});
