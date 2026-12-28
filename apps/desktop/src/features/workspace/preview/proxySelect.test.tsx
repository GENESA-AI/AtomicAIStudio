// AVEP-P1-P3 — Original|Proxy selection: explicit binding, honest
// missing/stale surfaces, canonical-geometry preservation, lifecycle
// panel actions. happy-dom — decode evidence is the CDP script's job.
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup, fireEvent, render, screen, waitFor,
} from "@testing-library/react";
import { createElement } from "react";
import type {
  Asset, MediaProxy, TimelineClip, TimelineDetail, TimelineTrack,
} from "../../../api/types";
import { PreviewCoordinator } from "./coordinator";
import { PreviewPlayer } from "./PreviewPlayer";
import type { Ctx2d } from "./compositor";
import { useApp } from "../../../stores/appStore";

const apiFetch = vi.fn();
const listMediaProxies = vi.fn();
const getPreviewCoverage = vi.fn();
const fetchAssetObjectUrl = vi.fn(() => Promise.resolve("blob:src"));
const fetchProxyObjectUrl = vi.fn(() => Promise.resolve("blob:px"));
const commitCommand = vi.fn(() => Promise.resolve({ revision: 4 }));
vi.mock("../../../api/client", () => ({
  apiFetch: (...a: unknown[]) => apiFetch(...a),
  listMediaProxies: (...a: unknown[]) => listMediaProxies(...a),
  getPreviewCoverage: (...a: unknown[]) => getPreviewCoverage(...a),
  fetchAssetObjectUrl: (...a: unknown[]) => fetchAssetObjectUrl(...a),
  fetchProxyObjectUrl: (...a: unknown[]) => fetchProxyObjectUrl(...a),
}));
vi.mock("../../../api/commands", () => ({
  commitCommand: (...a: unknown[]) => commitCommand(...a),
  previewCommand: vi.fn(),
}));

/* ── controllable frame sources ─────────────────────────────────── */
const st = vi.hoisted(() => ({
  sources: [] as { assetId: string; fpsNum: number; fpsDen: number;
    proxyId: string | null }[],
  drawable: { w: 640, h: 360 },
}));

vi.mock("./frameSource", async (importOriginal) => {
  const m = await importOriginal<typeof import("./frameSource")>();
  class FakeVideo {
    constructor(
      readonly projectId: string, readonly assetId: string,
      readonly fpsNum: number, readonly fpsDen: number,
      readonly proxyId: string | null = null) {
      st.sources.push({ assetId, fpsNum, fpsDen, proxyId });
    }
    prepare() { return Promise.resolve(); }
    async frameAt(idx: number) {
      return { ok: true, verified: true,
        drawable: { draw: {} as CanvasImageSource,
          w: st.drawable.w, h: st.drawable.h } };
    }
    current() {
      return { draw: {} as CanvasImageSource,
        w: st.drawable.w, h: st.drawable.h };
    }
    element() { return null; }
    dispose() { /* */ }
  }
  return { ...m, VideoFrameSource: FakeVideo,
    rvfcSupported: () => true };
});

/* ── fixtures ───────────────────────────────────────────────────── */
const TRACK = (id: string, over: Partial<TimelineTrack> = {}): TimelineTrack => ({
  id, project_id: "p", timeline_id: "t", kind: "video",
  name: id.toUpperCase(), position: 0,
  visible: true, locked: false, muted: false,
  gain_db: 0, solo: false,
  automation_json: "[]", automation_interp: "linear",
  created_at: "2026-01-01", ...over,
});
const CLIP = (id: string, over: Partial<TimelineClip> = {}): TimelineClip => ({
  id, project_id: "p", timeline_id: "t", track_id: "v1",
  start_frames: 0, position: 0,
  source_asset_id: "a", source_version_id: "v",
  source_sha256: "ab".repeat(32),
  in_frame: 0, out_frame: 72,
  src_frames: 72, src_fps_num: 24, src_fps_den: 1,
  src_duration_s: 3, src_has_audio: true, gain_db: 0,
  fade_in_units: 0, fade_in_curve: "linear",
  fade_out_units: 0, fade_out_curve: "linear",
  automation_json: "[]",
  shot_id: null, scene_id: null,
  created_at: "2026-01-01", ...over,
});
const DETAIL = (over: Partial<TimelineDetail> = {}): TimelineDetail => ({
  id: "t", project_id: "p", name: "Cut", description: "",
  fps_num: 24, fps_den: 1, status: "active", revision: 3,
  created_at: "2026-01-01", updated_at: "2026-01-01",
  tracks: [TRACK("v1")],
  clips: [CLIP("c0")],
  crossfades: [],
  total_duration_s: 3,
  undo_label: null, redo_label: null,
  ...over,
});
const ASSET = (over: Partial<Asset> = {}): Asset => ({
  id: "a", project_id: "p", kind: "video",
  name: "clip.mp4", byte_size: 1_000_000, sha256: "ab".repeat(32),
  media_json: { probe: { ok: true, codec: "h264",
    width: 640, height: 360, fps: 24, frames: 72, vfr: false } },
  created_at: "2026-01-01", ...over,
} as Asset);
const PROXY = (over: Partial<MediaProxy> = {}): MediaProxy => ({
  id: "px1", asset_id: "a", source_version_id: "v",
  source_sha256: "ab".repeat(32), profile: "p720",
  fingerprint: "fp", status: "ready",
  proxy_sha256: "cd".repeat(32), byte_size: 500_000,
  width: 640, height: 360, fps: "24/1", duration_s: 3,
  codec: "h264", frames: 72, job_id: "j1", error: null,
  file_url: "/api/projects/p/proxies/px1/file",
  contract: {}, created_at: "2026-01-01", updated_at: "2026-01-01",
  ...over,
});

function recCtx() {
  const calls: unknown[][] = [];
  const ctx: Ctx2d & { calls: unknown[][] } = {
    calls,
    save: () => calls.push(["save"]),
    restore: () => calls.push(["restore"]),
    transform: (...a: number[]) => calls.push(["transform", ...a]),
    drawImage: (...a: unknown[]) => calls.push(["drawImage", ...a]),
    fillRect: (...a: number[]) => calls.push(["fillRect", ...a]),
    globalAlpha: 1, fillStyle: "#000",
    canvas: { width: 640, height: 360 },
  };
  return ctx;
}

const LIST = (rows: MediaProxy[]) => ({
  proxies: rows, profiles: {}, default_profile: "p720",
  quota_bytes: 4 * 1024 ** 3, used_bytes: 500_000,
});

/* P-5 — a canonical coverage doc for the player-level tests: the
 * intervals classify the whole program as given; the coordinator
 * decides through it once attached. */
const COV = (ivOver: Record<string, unknown> = {}) => ({
  recipe: "atomic-hybrid-preview/v1", project_id: "p",
  timeline_id: "t", revision: 3, edl_sha256: "e".repeat(64),
  fps_num: 24, fps_den: 1, profile: "p720",
  modes: ["auto", "original", "proxy", "rendered"],
  default_mode: "auto", default_profile: "p720",
  intervals: [{ start: 0, end: 72, requires_rendered: false,
    reasons: [], original: "eligible", proxy: "missing",
    rendered: "missing", visual_clips: 1, ...ivOver }],
  limits: { max_segment_frames: 512, max_queued_jobs: 8,
    max_pending_frames: 2048, max_request_bytes: 8_388_608,
    aggregate_cap_bytes: 0, reserve_bytes: 0,
    prefetch_lookahead_frames: 512, max_auto_requests: 2 },
});

beforeEach(() => {
  cleanup();
  st.sources.length = 0;
  st.drawable = { w: 640, h: 360 };
  apiFetch.mockReset();
  listMediaProxies.mockReset();
  getPreviewCoverage.mockReset();
  /* P-5 — default: no coverage map (the coordinator's legacy path
   * stays testable); the unified-mode tests opt in. */
  getPreviewCoverage.mockResolvedValue(null);
  commitCommand.mockReset();
  commitCommand.mockResolvedValue({ revision: 4 });
  apiFetch.mockImplementation((path: string) => {
    if (path.includes("/proxies")) return Promise.resolve(LIST([PROXY()]));
    return Promise.resolve({ items: [ASSET()], total: 1 });
  });
  listMediaProxies.mockResolvedValue(LIST([PROXY()]));
  useApp.getState().setPreviewProxyProfile(null);
  useApp.getState().setPreviewMode("auto");
  useApp.getState().setPreviewSegmentProfile(null);
  useApp.getState().setEditFrame(0);
  useApp.setState({ jobs: {}, projects: [], currentProjectId: null });
});

describe("PreviewCoordinator — proxy selection", () => {
  it("null selection decodes the original source", async () => {
    const c = new PreviewCoordinator();
    await c.attach(recCtx(), DETAIL(), "p");
    expect(await c.requestFrame(5)).toBe(5);
    expect(st.sources).toEqual([
      { assetId: "a", fpsNum: 24, fpsDen: 1, proxyId: null }]);
  });

  it("selected ready proxy binds its row — same fps + frame index", async () => {
    const c = new PreviewCoordinator();
    await c.attach(recCtx(), DETAIL(), "p");
    c.setSourceProfile("p720");
    expect(await c.requestFrame(5)).toBe(5);
    expect(st.sources).toEqual([
      { assetId: "a", fpsNum: 24, fpsDen: 1, proxyId: "px1" }]);
    expect(c.currentOps[0].kind).toBe("clip");
    expect(c.currentOps[0].frameIdx).toBe(5);
  });

  it("proxy dims never move canonical geometry — fit uses source dims", async () => {
    st.drawable = { w: 320, h: 180 }; // decoded proxy bitmap, half size
    const ctx = recCtx();
    const c = new PreviewCoordinator();
    await c.attach(ctx, DETAIL(), "p");
    c.setSourceProfile("p720");
    expect(await c.requestFrame(0)).toBe(0);
    // Source is 640×360 in a 640×360 canvas → fitted 640×360. If the
    // proxy's 320×180 pixels had leaked into the fit, fittedW would be
    // 320 — it must not.
    expect(c.currentOps[0].fittedW).toBe(640);
    expect(c.currentOps[0].fittedH).toBe(360);
  });

  it("missing proxy → refused placeholder + honest diagnostic, never "
     + "a silent fallback to the original", async () => {
    const diags: string[] = [];
    apiFetch.mockImplementation((path: string) => {
      if (path.includes("/proxies")) return Promise.resolve(LIST([]));
      return Promise.resolve({ items: [ASSET()], total: 1 });
    });
    const c = new PreviewCoordinator(
      { onDiagnostics: (d) => diags.push(...d) });
    const ctx = recCtx();
    await c.attach(ctx, DETAIL(), "p");
    c.setSourceProfile("p1080");
    expect(await c.requestFrame(0)).toBe(0);
    expect(c.currentOps[0].kind).toBe("refused");
    expect(st.sources).toEqual([]); // no source created at all
    expect(diags.join(" ")).toContain("p1080");
    expect(diags.join(" ")).toContain("missing");
  });

  it("stale proxy rows refuse honestly (source replaced)", async () => {
    const diags: string[] = [];
    apiFetch.mockImplementation((path: string) => {
      if (path.includes("/proxies")) {
        return Promise.resolve(LIST([PROXY({ status: "stale",
          file_url: null })]));
      }
      return Promise.resolve({ items: [ASSET()], total: 1 });
    });
    const c = new PreviewCoordinator(
      { onDiagnostics: (d) => diags.push(...d) });
    await c.attach(recCtx(), DETAIL(), "p");
    c.setSourceProfile("p720");
    expect(await c.requestFrame(0)).toBe(0);
    expect(c.currentOps[0].kind).toBe("refused");
    expect(diags.join(" ")).toContain("stale");
  });

  it("switching back to Original re-binds the source", async () => {
    const c = new PreviewCoordinator();
    await c.attach(recCtx(), DETAIL(), "p");
    c.setSourceProfile("p720");
    await c.requestFrame(1);
    c.setSourceProfile(null);
    expect(await c.requestFrame(2)).toBe(2);
    expect(st.sources.at(-1)!.proxyId).toBeNull();
    expect(c.currentOps[0].kind).toBe("clip");
  });

  it("refreshProxies picks up a newly-ready row", async () => {
    const c = new PreviewCoordinator();
    await c.attach(recCtx(), DETAIL(), "p");
    c.setSourceProfile("p720");
    // Row flipped to ready after generation completed.
    await c.refreshProxies([PROXY({ id: "px9" })]);
    expect(await c.requestFrame(0)).toBe(0);
    expect(st.sources.at(-1)!.proxyId).toBe("px9");
  });
});

describe("PreviewPlayer — source selector + proxies panel", () => {
  const getCtx = vi.fn();
  beforeEach(() => {
    getCtx.mockReset();
    getCtx.mockReturnValue({
      calls: [] as unknown[][],
      save() { /* */ }, restore() { /* */ },
      transform() { /* */ }, drawImage() { /* */ }, fillRect() { /* */ },
      globalAlpha: 1, fillStyle: "#000",
      canvas: { width: 640, height: 360 },
    });
    HTMLCanvasElement.prototype.getContext = getCtx as never;
  });

  it("P-5 — the unified mode select lists the four selections", async () => {
    render(createElement(PreviewPlayer,
      { detail: DETAIL(), projectId: "p" }));
    await waitFor(() =>
      expect(screen.getByTestId("preview-state").textContent)
        .toBe("ready"));
    const sel = screen.getByTestId("preview-mode") as HTMLSelectElement;
    expect(sel.value).toBe("auto");
    const labels = [...sel.options].map((o) => o.textContent);
    expect(labels.join("|")).toContain("Automatic — recommended");
    expect(labels.join("|")).toContain("Original");
    expect(labels.join("|")).toContain("Proxy preferred");
    expect(labels.join("|")).toContain("Rendered");
    // the unified quality select governs rendered + proxy decode
    expect(screen.getByTestId("preview-quality")).toBeTruthy();
  });

  it("P-5 — proxy mode binds ready proxies at the unified quality", async () => {
    getPreviewCoverage.mockResolvedValue(COV({ proxy: "ready" }));
    render(createElement(PreviewPlayer,
      { detail: DETAIL(), projectId: "p" }));
    await waitFor(() =>
      expect(screen.getByTestId("preview-state").textContent)
        .toBe("ready"));
    const sel = screen.getByTestId("preview-mode");
    fireEvent.change(sel, { target: { value: "proxy" } });
    await waitFor(() =>
      expect(screen.getByTestId("mode-note").textContent)
        .toContain("Proxy preferred"));
    expect(useApp.getState().previewMode).toBe("proxy");
    // p720 is the unified default quality → row px1 binds
    await waitFor(() =>
      expect(st.sources.at(-1)?.proxyId).toBe("px1"));
  });

  it("P-5 — proxy mode with no coverage falls back to original honestly", async () => {
    getPreviewCoverage.mockResolvedValue(COV({ proxy: "missing" }));
    render(createElement(PreviewPlayer,
      { detail: DETAIL(), projectId: "p" }));
    await waitFor(() =>
      expect(screen.getByTestId("preview-state").textContent)
        .toBe("ready"));
    const sel = screen.getByTestId("preview-mode");
    fireEvent.change(sel, { target: { value: "proxy" } });
    await waitFor(() =>
      expect(screen.getByTestId("segment-status").textContent)
        .toContain("original"));
    // documented faithful fallback — never a refused placeholder
    await waitFor(() =>
      expect(st.sources.at(-1)?.proxyId).toBeNull());
  });

  it("P-5 — rendered-required coverage shows the honest unavailable state", async () => {
    getPreviewCoverage.mockResolvedValue(COV({
      requires_rendered: true, reasons: ["enabled virtual camera"],
      original: "ineligible", proxy: "n/a" }));
    render(createElement(PreviewPlayer,
      { detail: DETAIL(), projectId: "p" }));
    await waitFor(() =>
      expect(screen.getByTestId("preview-state").textContent)
        .toBe("ready"));
    await waitFor(() =>
      expect(screen.getByTestId("preview-fidelity").textContent)
        .toContain("unavailable — requires rendered preview"));
    expect(screen.getByTestId("unavailable-note")).toBeTruthy();
    // the coverage strip marks the interval red (requires-rendered)
    expect(screen.getByTestId("coverage-iv-0")
      .getAttribute("data-kind")).toBe("unavailable");
  });

  it("P-5 — the coverage strip renders the canonical intervals", async () => {
    getPreviewCoverage.mockResolvedValue(COV({ proxy: "ready" }));
    render(createElement(PreviewPlayer,
      { detail: DETAIL(), projectId: "p" }));
    await waitFor(() =>
      expect(screen.getByTestId("preview-state").textContent)
        .toBe("ready"));
    await waitFor(() =>
      expect(screen.getByTestId("preview-coverage")).toBeTruthy());
    expect(screen.getByTestId("coverage-iv-0")
      .getAttribute("data-kind")).toBe("proxy");
    expect(screen.getByTestId("coverage-playhead")).toBeTruthy();
  });

  it("proxies panel: statuses, generate/delete commits, job cancel", async () => {
    // Two rows: p720 ready, p540 generating under running job j1.
    apiFetch.mockImplementation((path: string) => {
      if (path.includes("/proxies")) {
        return Promise.resolve(LIST([
          PROXY({ id: "px1", profile: "p720", job_id: "j0" }),
          PROXY({ id: "px2", profile: "p540", status: "generating",
            job_id: "j1", file_url: null, byte_size: null }),
        ]));
      }
      return Promise.resolve({ items: [ASSET()], total: 1 });
    });
    listMediaProxies.mockResolvedValue(LIST([
      PROXY({ id: "px1", profile: "p720", job_id: "j0" }),
      PROXY({ id: "px2", profile: "p540", status: "generating",
        job_id: "j1", file_url: null, byte_size: null }),
    ]));
    useApp.setState({
      jobs: { j1: { id: "j1", project_id: "p",
        adapter_id: "ops.asset.proxy", kind: "proxy",
        status: "running", progress: 0.4, message: "",
        error: null, resumable: false, output_asset_id: null,
        command_id: null, created_at: "2026-01-01",
        completed_at: null } },
      projects: [{ id: "p", revision: 7 } as never],
      currentProjectId: "p",
    });
    render(createElement(PreviewPlayer,
      { detail: DETAIL(), projectId: "p" }));
    await waitFor(() =>
      expect(screen.getByTestId("preview-state").textContent)
        .toBe("ready"));
    fireEvent.click(screen.getByTestId("proxy-panel-toggle"));
    const panel = await screen.findByTestId("proxy-panel");
    expect(panel).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByTestId("proxy-status-a-p720").textContent)
        .toContain("ready"));
    expect(screen.getByTestId("proxy-status-a-p540").textContent)
      .toContain("40%");
    // p1080 has no row → a Generate button commits the governed command.
    const btns = [...panel.querySelectorAll("button")];
    const gen = btns.filter((b) => b.textContent === "Generate");
    expect(gen.length).toBe(1);
    fireEvent.click(gen[0]);
    await waitFor(() =>
      expect(commitCommand).toHaveBeenCalledWith(
        "p", 7, "asset.proxy.generate",
        { asset_id: "a", profile: "p1080", regenerate: false }));
    // The ready row's Regenerate passes regenerate: true; Delete commits.
    const regen = btns.find((b) => b.textContent === "Regenerate")!;
    fireEvent.click(regen);
    await waitFor(() =>
      expect(commitCommand).toHaveBeenCalledWith(
        "p", 7, "asset.proxy.generate",
        { asset_id: "a", profile: "p720", regenerate: true }));
    const del = btns.find((b) => b.textContent === "Delete")!;
    fireEvent.click(del);
    await waitFor(() =>
      expect(commitCommand).toHaveBeenCalledWith(
        "p", 7, "asset.proxy.delete", { proxy_id: "px1" }));
    // The running job's Cancel hits the jobs endpoint.
    const cancel = btns.find((b) => b.textContent === "Cancel")!;
    fireEvent.click(cancel);
    await waitFor(() =>
      expect(apiFetch).toHaveBeenCalledWith(
        "/api/jobs/j1/cancel", { method: "POST" }));
  });
});
