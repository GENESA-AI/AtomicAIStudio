// AVEP-3-I3 — governed camera surface regression coverage.
// 1) successive governed edits refetch the camera row so every
//    commit pins the CURRENT authoritative revision (stale views
//    refuse honestly — the same failure class as I2-QM-R3-F01);
// 2) the badge/panel surface the enabled-camera preview gap honestly;
// 3) viewport gestures translate to one governed camera.ops batch
//    computed before the deferred commit.
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup, fireEvent, render, screen, waitFor,
} from "@testing-library/react";
import { createElement } from "react";
import type {
  CameraRow, TimelineClip, TimelineDetail,
} from "../../../api/types";

/* ── mutable rows the "server" owns — refresh() refetches them ──── */

const row: CameraRow = {
  id: "cam-1", name: "Hero", contract: "cameraspec/v1", enabled: true,
  spec: { version: 1, channels: {}, path: null },
  revision: 3, created_at: "t", updated_at: "t",
};

const commitCamera = vi.fn(
  (_pid: string, _type: string, _p: Record<string, unknown>) => {
    row.revision += 1;
    return Promise.resolve({});
  });
const previewCamera = vi.fn(() => Promise.resolve({}));
const listCamerasCalls = vi.fn();
vi.mock("./cameraBridge", async (importActual) => {
  const real = await importActual<typeof import("./cameraBridge")>();
  return {
    ...real,
    commitCamera: (...a: unknown[]) =>
      commitCamera(a[0] as string, a[1] as string,
        a[2] as Record<string, unknown>),
    previewCamera: (...a: unknown[]) => previewCamera(...a),
  };
});

vi.mock("../../../api/client", async (importActual) => {
  const real = await importActual<typeof import("../../../api/client")>();
  return {
    ...real,
    listCameras: () => { listCamerasCalls();
      return Promise.resolve([{ ...row,
        spec: JSON.parse(JSON.stringify(row.spec)) }]); },
    listSpatialPaths: () => Promise.resolve([]),
    /* AVEP-3-I4 — the FollowPanel's library fetch (empty: no follow
     * bound to the test camera). */
    listCameraFollows: () => Promise.resolve([]),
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

import { CameraPanel, CameraBadge } from "./CameraPanel";

const CLIP = {
  id: "clip-abc123", project_id: "p1", timeline_id: "t1",
  track_id: "tr1", shot_id: "shot-9",
  start_frames: 0, position: 0,
  source_asset_id: "a", source_version_id: "v", source_sha256: "s",
  in_frame: 0, out_frame: 96, src_frames: 96,
  src_fps_num: 24, src_fps_den: 1, src_duration_s: 4,
  src_has_audio: false, gain_db: 0,
  fade_in_units: 0, fade_in_curve: "linear",
  fade_out_units: 0, fade_out_curve: "linear",
  automation_json: "[]", automation_interp: "linear",
  spatial: { version: 1, binding: null },
  camera: null,
} as TimelineClip;

const DETAIL = {
  id: "t1", project_id: "p1", name: "tl", description: "",
  fps_num: 24, fps_den: 1, status: "active", revision: 5,
  clips: [CLIP], tracks: [], crossfades: [],
  camera_assignments: [],
  total_duration_s: 4, undo_label: null, redo_label: null,
  created_at: "t", updated_at: "t",
} as unknown as TimelineDetail;

/* svg rect stubbed 640×360 against the 460×300 viewBox */
beforeEach(() => {
  commitCamera.mockClear();
  previewCamera.mockClear();
  row.revision = 3;
  vi.spyOn(Element.prototype, "getBoundingClientRect")
    .mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 640, bottom: 360,
      width: 640, height: 360, toJSON: () => ({}),
    } as DOMRect);
});

const selectCam = async () => {
  fireEvent.change(await screen.findByLabelText("Camera"),
    { target: { value: "cam-1" } });
  await screen.findByTestId("camera-viewport");
};

describe("CameraBadge — honest preview-gap surface", () => {
  it("enabled committed camera announces the preview gap + export render", () => {
    const c = { ...CLIP, camera: {
      version: 1, source: "shot" as const,
      camera: { id: "cam-1", name: "Hero", enabled: true,
                spec: row.spec },
      assignment: { id: "as-1", timeline_id: "t1", shot_id: "shot-9",
                    camera_id: "cam-1" } } } as TimelineClip;
    render(createElement(CameraBadge, { clip: c }));
    const b = screen.getByTestId("camera-badge");
    expect(b.textContent).toContain("camera·preview-off");
    expect(b.getAttribute("title")).toContain("export renders");
    cleanup();
  });

  it("disabled committed camera shows inert, not preview-off", () => {
    const c = { ...CLIP, camera: {
      version: 1, source: "shot" as const,
      camera: { id: "cam-1", name: "Hero", enabled: false,
                spec: row.spec },
      assignment: { id: "as-1", timeline_id: "t1", shot_id: "shot-9",
                    camera_id: "cam-1" } } } as TimelineClip;
    render(createElement(CameraBadge, { clip: c }));
    expect(screen.getByTestId("camera-badge").textContent)
      .toContain("camera·off");
    cleanup();
  });

  it("no camera resolves nothing — no chip", () => {
    render(createElement(CameraBadge, { clip: CLIP }));
    expect(screen.queryByTestId("camera-badge")).toBeNull();
    cleanup();
  });
});

describe("CameraPanel — governed flow", () => {
  it("shows the enabled-camera status note when the selected camera " +
    "is enabled", async () => {
    row.enabled = true;
    render(createElement(CameraPanel, {
      clip: CLIP, detail: DETAIL, clipLocal: 12,
      busy: false, onChanged: vi.fn() }));
    await selectCam();
    expect(screen.getByTestId("camera-refusal-note").textContent)
      .toContain("export renders");
    cleanup();
  });

  it("a pan gesture commits ONE camera.ops batch carrying the current "
    + "revision pin; the second gesture pins the bumped revision",
  async () => {
    row.enabled = false;
    const onChanged = vi.fn(() => Promise.resolve());
    render(createElement(CameraPanel, {
      clip: CLIP, detail: DETAIL, clipLocal: 12,
      busy: false, onChanged }));
    await selectCam();
    const vp = screen.getByTestId("camera-viewport")
      .querySelector("svg")!;
    /* first drag → camera.ops pinned at revision 3 */
    fireEvent.pointerDown(vp, { clientX: 100, clientY: 100,
                                pointerId: 1 });
    fireEvent.pointerMove(vp, { clientX: 140, clientY: 130,
                                pointerId: 1 });
    fireEvent.pointerUp(vp, { clientX: 140, clientY: 130,
                              pointerId: 1 });
    await waitFor(() => expect(commitCamera).toHaveBeenCalledTimes(1));
    const [t1, p1] = [commitCamera.mock.calls[0][1],
                      commitCamera.mock.calls[0][2]];
    expect(t1).toBe("camera.ops");
    expect(p1.expected_camera_revision).toBe(3);
    /* the staged ops carry the computed pan delta (cx/cy statics for
     * an unkeyed camera) — computed before the deferred commit. */
    const ops1 = p1.operations as { op: string; param: string;
                                    value: number }[];
    expect(ops1.map((o) => `${o.op}:${o.param}`).sort())
      .toEqual(["cam.static:cx", "cam.static:cy"]);
    expect(ops1.find((o) => o.param === "cx")!.value)
      .toBeGreaterThan(0);
    /* second drag → the refetched revision 4 is pinned */
    fireEvent.pointerDown(vp, { clientX: 140, clientY: 130,
                                pointerId: 2 });
    fireEvent.pointerMove(vp, { clientX: 170, clientY: 160,
                                pointerId: 2 });
    fireEvent.pointerUp(vp, { clientX: 170, clientY: 160,
                              pointerId: 2 });
    await waitFor(() => expect(commitCamera).toHaveBeenCalledTimes(2));
    expect(commitCamera.mock.calls[1][2].expected_camera_revision)
      .toBe(4);
    expect(onChanged).toHaveBeenCalled();
    cleanup();
  });

  it("Escape cancels an in-flight gesture — nothing commits", async () => {
    row.enabled = false;
    render(createElement(CameraPanel, {
      clip: CLIP, detail: DETAIL, clipLocal: 12,
      busy: false, onChanged: vi.fn() }));
    await selectCam();
    const vp = screen.getByTestId("camera-viewport")
      .querySelector("svg")!;
    fireEvent.pointerDown(vp, { clientX: 100, clientY: 100,
                                pointerId: 1 });
    fireEvent.pointerMove(vp, { clientX: 200, clientY: 200,
                                pointerId: 1 });
    fireEvent.keyDown(vp, { key: "Escape" });
    fireEvent.pointerUp(vp, { clientX: 200, clientY: 200,
                              pointerId: 1 });
    await new Promise((r) => setTimeout(r, 20));
    expect(commitCamera).not.toHaveBeenCalled();
    expect(screen.getByTestId("camera-issue").textContent)
      .toContain("cancelled");
    cleanup();
  });

  it("inspector 'Key' commits key.set at the playhead frame", async () => {
    row.enabled = false;
    render(createElement(CameraPanel, {
      clip: CLIP, detail: DETAIL, clipLocal: 12,
      busy: false, onChanged: vi.fn() }));
    await selectCam();
    fireEvent.change(screen.getByLabelText("camera zoom"),
      { target: { value: "2.5" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Key" })[2]);
    await waitFor(() => expect(commitCamera).toHaveBeenCalledTimes(1));
    const p = commitCamera.mock.calls[0][2];
    expect(p.operations).toEqual([
      { op: "key.set", param: "zoom", frame: 12, value: 2.5 }]);
    cleanup();
  });

  it("a governed refusal re-syncs the library so a retry commits — " +
     "regression for run() not refreshing after a 422 (WebView2-H)",
  async () => {
    const before = listCamerasCalls.mock.calls.length;
    commitCamera.mockRejectedValueOnce(new Error(
      "422: camera revision conflict: expected 3, current 4"));
    render(createElement(CameraPanel, {
      clip: CLIP, detail: DETAIL, clipLocal: 12,
      busy: false, onChanged: vi.fn() }));
    await selectCam();
    fireEvent.change(screen.getByLabelText("camera zoom"),
      { target: { value: "2.5" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Set" })[2]);
    /* refused commit → error surfaces AND the library refetches so
     * the next commit pins the server's CURRENT revision. */
    await waitFor(() =>
      expect(listCamerasCalls.mock.calls.length)
        .toBeGreaterThanOrEqual(before + 2));
    expect(screen.getByText(/revision conflict/i)).toBeTruthy();
    /* the very next governed action commits — no stale pin pinned
     * from the refused view */
    fireEvent.change(screen.getByLabelText("camera zoom"),
      { target: { value: "3.0" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Set" })[2]);
    await waitFor(() => expect(commitCamera).toHaveBeenCalledTimes(2));
    expect(commitCamera.mock.calls[1][2].operations)
      .toEqual([{ op: "cam.static", param: "zoom", value: 3.0 }]);
    cleanup();
  });
});
