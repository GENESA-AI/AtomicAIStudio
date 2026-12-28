/** AVEP-3-I4 — governed follow inspector tests.
 *
 * Every mutation rides camerafollow.* via preview → approval → commit
 * pinned by expected_follow_revision; a refused commit re-syncs the
 * row so the next commit pins the fresh revision.
 */
import { cleanup, fireEvent, render, screen, waitFor }
  from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi }
  from "vitest";
import type {
  CameraFollowRow, CameraRow, TimelineDetail,
} from "../../../api/types";

const SPEC = {
  version: 1, mode: "smooth", targets: [],
  anchor: { u: 0.5, v: 0.5 }, offset: { x: 0, y: 0 },
  axes: "both", smoothing: { tau_seconds: 0.3 },
  temporal: { lead_frames: 0, lag_frames: 0 },
  dead_zone: { w: 0.2, h: 0.2 },
  framing: { adaptive_zoom: false, margin: 0.15,
             min_zoom: null, max_zoom: null, zoom_tau_seconds: 0.5 },
  path: { path_id: null, mode: "project", offset_x: 0, offset_y: 0 },
  override: { enabled: false, dx: 0, dy: 0, zoom_scale: 1 },
  fallback: "hold",
};

const row: CameraFollowRow = {
  id: "fol-1", camera_id: "cam-1", contract: "camerafollow/v1",
  enabled: false, spec: SPEC as CameraFollowRow["spec"],
  revision: 2, created_at: "t", updated_at: "t",
};

const CAM: CameraRow = {
  id: "cam-1", name: "Hero", contract: "cameraspec/v1",
  enabled: false, spec: {} as CameraRow["spec"],
  revision: 4, created_at: "t", updated_at: "t",
} as unknown as CameraRow;

let followsInLib: CameraFollowRow[] = [];
const commitFollow = vi.fn((_p: string, _t: string,
                            _pl: Record<string, unknown>) =>
    Promise.resolve({}));
const previewFollow = vi.fn(() =>
    Promise.resolve({ summary: "delete the follow", warnings: [] }));
vi.mock("./followBridge", async (importActual) => {
  const real = await importActual<typeof import("./followBridge")>();
  return {
    ...real,
    commitFollow: (...a: unknown[]) =>
      commitFollow(a[0] as string, a[1] as string,
        a[2] as Record<string, unknown>),
    previewFollow: (...a: unknown[]) => previewFollow(...a),
  };
});

vi.mock("../../../api/client", async (importActual) => {
  const real = await importActual<typeof import("../../../api/client")>();
  return {
    ...real,
    listCameraFollows: () =>
      Promise.resolve(followsInLib.map((f) => ({ ...f,
        spec: JSON.parse(JSON.stringify(f.spec)) }))),
    listSpatialPaths: () => Promise.resolve([]),
    followEvalAt: () => Promise.resolve(null),
  };
});

vi.mock("../../../stores/appStore", () => ({
  useApp: (sel: (s: unknown) => unknown) => sel({
    currentProjectId: "p1",
    currentProject: () => ({ id: "p1", revision: 7 }),
    pendingEdit: null,
  }),
}));
import { useApp } from "../../../stores/appStore";
(useApp as unknown as { getState: () => unknown }).getState = () => ({
  currentProject: () => ({ id: "p1", revision: 7 }),
});

import { FollowPanel } from "./FollowPanel";

const DETAIL = {
  id: "t1", project_id: "p1", fps_num: 24, fps_den: 1,
  clips: [], tracks: [], crossfades: [], camera_assignments: [],
} as unknown as TimelineDetail;

beforeEach(() => {
  commitFollow.mockClear();
  previewFollow.mockClear();
  row.revision = 2; row.enabled = false;
  followsInLib = [{ ...row,
    spec: JSON.parse(JSON.stringify(row.spec)) }];
});
afterEach(() => cleanup());

const mount = () =>
  render(<FollowPanel cam={CAM} detail={DETAIL} tlFrame={10}
    busy={false} onChanged={() => {}} />);

describe("FollowPanel", () => {
  it("creates a disabled follow bound to the camera", async () => {
    followsInLib = [];
    mount();
    await waitFor(() => screen.getByTestId("follow-create"));
    fireEvent.click(screen.getByTestId("follow-create"));
    await waitFor(() => expect(commitFollow).toHaveBeenCalledTimes(1));
    const [type, payload] = [commitFollow.mock.calls[0][1],
                             commitFollow.mock.calls[0][2]];
    expect(type).toBe("camerafollow.create");
    expect(payload.camera_id).toBe("cam-1");
    expect(payload.enabled).toBeUndefined();
  });

  it("commits fol.enable pinned by the current follow revision",
    async () => {
      mount();
      await waitFor(() => screen.getByTestId("follow-enable-toggle"));
      fireEvent.click(screen.getByTestId("follow-enable-toggle"));
      await waitFor(() => expect(commitFollow).toHaveBeenCalledTimes(1));
      const [type, payload] = [commitFollow.mock.calls[0][1],
                               commitFollow.mock.calls[0][2]];
      expect(type).toBe("camerafollow.ops");
      expect(payload.follow_id).toBe("fol-1");
      expect(payload.expected_follow_revision).toBe(2);
      expect(payload.operations).toEqual([
        { op: "fol.enable", enabled: true }]);
    });

  it("a refused commit re-syncs the row so the next commit pins the " +
     "fresh revision", async () => {
      mount();
      await waitFor(() => screen.getByTestId("follow-enable-toggle"));
      commitFollow.mockRejectedValueOnce(new Error(
        "422: follow revision conflict (expected 2, actual 5)"));
      /* the server owns the row — the refusal bumps the LIBRARY copy;
       * the panel's re-fetch must see revision 5. */
      followsInLib[0].revision = 5;
      fireEvent.click(screen.getByTestId("follow-enable-toggle"));
      await waitFor(() => screen.getByTestId("follow-error"));
      fireEvent.click(screen.getByTestId("follow-enable-toggle"));
      await waitFor(() => expect(commitFollow).toHaveBeenCalledTimes(2));
      expect(commitFollow.mock.calls[1][2].expected_follow_revision)
        .toBe(5);
    });

  it("delete flows through preview → apply", async () => {
    mount();
    await waitFor(() => screen.getByTestId("follow-state"));
    fireEvent.click(screen.getByText("Delete…"));
    await waitFor(() =>
      screen.getByTestId("follow-delete-proposal"));
    expect(previewFollow).toHaveBeenCalledWith(
      "p1", "camerafollow.delete",
      { follow_id: "fol-1", expected_follow_revision: 2 });
    fireEvent.click(screen.getByText("Apply delete"));
    await waitFor(() => expect(commitFollow).toHaveBeenCalledTimes(1));
    expect(commitFollow.mock.calls[0][1]).toBe("camerafollow.delete");
  });

  it("mode select stages fol.mode through the ops pin", async () => {
    mount();
    await waitFor(() => screen.getByLabelText("Follow mode"));
    fireEvent.change(screen.getByLabelText("Follow mode"),
      { target: { value: "dead_zone" } });
    await waitFor(() => expect(commitFollow).toHaveBeenCalledTimes(1));
    expect(commitFollow.mock.calls[0][2].operations).toEqual([
      { op: "fol.mode", mode: "dead_zone" }]);
  });
});
