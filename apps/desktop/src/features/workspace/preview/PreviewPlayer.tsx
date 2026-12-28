/**
 * AVEP-P1-I12 — the shared preview player surface (Package A/F).
 *
 * One component mounted by every timeline-bearing workspace: it binds
 * the committed TimelineDetail to a PreviewCoordinator (verified
 * decoded frames + canonical canvas composite) and a PreviewTransport
 * (audio-clock playback, scrub, frame-step). Pending UCC edits never
 * reach the composite — only the committed `detail` prop paints.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  MediaProxy, PreviewSegment, TimelineDetail,
} from "../../../api/types";
import {
  apiFetch, listMediaProxies, listPreviewSegments,
} from "../../../api/client";
import { commitCommand } from "../../../api/commands";
import {
  clearSegments, coveringSegment, pollSegments, requestSegment,
} from "./previewSegments";
import { useApp } from "../../../stores/appStore";
import { fmtTc } from "../timelineMath";
import { fmtBytes } from "../BackupsPage";
import { AudioPreviewEngine } from "../audioPreview";
import {
  PreviewCoordinator, type FidelityLabel, type PreviewState,
} from "./coordinator";
import { PreviewTransport, type TransportState } from "./transport";
import { visualProgramEnd } from "./frameMap";
import type { Ctx2d } from "./compositor";

/** P-3 — fixed profile menu (mirrors backend proxy.PROFILES). */
const PROXY_PROFILES = [
  { id: "p540", label: "540p" },
  { id: "p720", label: "720p" },
  { id: "p1080", label: "1080p" },
];

/** P-4 — segment quality menu (mirrors backend preview.PROFILES;
 * p720 is the recommended default). */
const SEGMENT_PROFILES = [
  { id: "p540", label: "Fast — 540p" },
  { id: "p720", label: "Balanced — 720p" },
  { id: "p1080", label: "High — 1080p" },
];
/** One render request covers a bounded window from the playhead —
 * mirrors backend preview.MAX_SEGMENT_FRAMES. */
const SEGMENT_FRAMES = 512;

export interface PreviewPlayerProps {
  detail: TimelineDetail;
  projectId: string;
  /** Resolves the shared audio-preview engine (e.g. TimelineEditor's
   * lazy `preview()` factory) — when absent the player owns one for
   * its mount lifetime. */
  engine?: () => AudioPreviewEngine | null;
}

const STATE_BADGE: Record<PreviewState, { cls: string; label: string }> = {
  idle: { cls: "text-faint", label: "idle" },
  loading: { cls: "text-amber", label: "loading…" },
  ready: { cls: "text-teal", label: "ready" },
  playing: { cls: "text-teal", label: "playing" },
  paused: { cls: "text-muted", label: "paused" },
  buffering: { cls: "text-amber", label: "buffering…" },
  stale: { cls: "text-amber", label: "stale — refresh" },
  degraded: { cls: "text-amber", label: "degraded" },
  failed: { cls: "text-red", label: "failed" },
  unavailable: { cls: "text-faint", label: "unavailable" },
};

export function PreviewPlayer({ detail, projectId, engine }: PreviewPlayerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const coordRef = useRef<PreviewCoordinator | null>(null);
  const transportRef = useRef<PreviewTransport | null>(null);
  const ownEngine = useRef<AudioPreviewEngine | null>(null);
  const [state, setState] = useState<PreviewState>("idle");
  const [tstate, setTstate] = useState<TransportState>("idle");
  const [fidelity, setFidelity] = useState<FidelityLabel>("schematic");
  const [diags, setDiags] = useState<string[]>([]);
  const [canvasPx, setCanvasPx] = useState({ w: 0, h: 0 });
  const editFrame = useApp((s) => s.editFrame);
  const setEditFrame = useApp((s) => s.setEditFrame);
  const proxyProfile = useApp((s) => s.previewProxyProfile);
  const setProxyProfile = useApp((s) => s.setPreviewProxyProfile);
  const jobs = useApp((s) => s.jobs);
  const [proxies, setProxies] = useState<MediaProxy[]>([]);
  const [proxyStorage, setProxyStorage] = useState<
    { used: number; quota: number } | null>(null);
  const [proxyPanel, setProxyPanel] = useState(false);
  const [proxyErr, setProxyErr] = useState<string | null>(null);
  /* P-4 — rendered-segment mode + rows. */
  const renderedMode = useApp((s) => s.previewRenderedMode);
  const setRenderedMode = useApp((s) => s.setPreviewRenderedMode);
  const segmentProfile = useApp((s) => s.previewSegmentProfile);
  const setSegmentProfile = useApp((s) => s.setPreviewSegmentProfile);
  const [segments, setSegments] = useState<PreviewSegment[]>([]);
  const [segStorage, setSegStorage] = useState<
    { used: number; quota: number } | null>(null);
  const [segErr, setSegErr] = useState<string | null>(null);
  const [segBusy, setSegBusy] = useState(false);

  const getEngine = useCallback((): AudioPreviewEngine | null => {
    if (engine) return engine();
    if (!ownEngine.current) ownEngine.current = new AudioPreviewEngine();
    return ownEngine.current;
  }, [engine]);

  const coord = useCallback((): PreviewCoordinator => {
    if (!coordRef.current) {
      coordRef.current = new PreviewCoordinator({
        onState: setState,
        onFidelity: setFidelity,
        onDiagnostics: setDiags,
      });
    }
    return coordRef.current;
  }, []);

  const transport = useCallback((): PreviewTransport => {
    if (!transportRef.current) {
      transportRef.current = new PreviewTransport(
        coord(), detail, projectId, getEngine,
        { onSeek: setEditFrame, onState: setTstate });
    }
    return transportRef.current;
  }, [coord, detail, projectId, getEngine, setEditFrame]);

  /* P-3 — proxy rows for the selector + panel. Fetched on attach and
   * re-pulled when a proxy-lane job changes STATE (progress ticks ride
   * the jobs store directly — a refetch per tick would be chatty). */
  const refreshProxyRows = useCallback(async () => {
    try {
      const r = await listMediaProxies(projectId);
      setProxies(r.proxies);
      setProxyStorage(
        r.used_bytes != null && r.quota_bytes != null
          ? { used: r.used_bytes, quota: r.quota_bytes } : null);
      const c = coordRef.current;
      if (c) {
        await c.refreshProxies(r.proxies);
        void c.requestFrame(useApp.getState().editFrame);
      }
    } catch (e) {
      setProxyErr((e as Error).message);
    }
  }, [projectId]);

  const proxyJobSig = Object.values(jobs)
    .filter((j) => j.adapter_id === "ops.asset.proxy")
    .map((j) => `${j.id}:${j.status}`).join("|");
  const sigSeen = useRef(false);
  useEffect(() => {
    if (!sigSeen.current) { sigSeen.current = true; return; }
    void refreshProxyRows();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proxyJobSig]);

  /* P-4 — segment rows for the bound timeline. Re-pulled when a
   * preview-lane job changes STATE; the coordinator gets them so a
   * revoked/ready blob is never decoded stale. */
  const refreshSegmentRows = useCallback(async () => {
    try {
      const r = await listPreviewSegments(projectId, detail.id);
      setSegments(r.segments);
      setSegStorage(
        r.used_bytes != null && r.quota_bytes != null
          ? { used: r.used_bytes, quota: r.quota_bytes } : null);
      const c = coordRef.current;
      if (c) {
        await c.refreshSegments(r.segments);
        void c.requestFrame(useApp.getState().editFrame);
      }
    } catch (e) {
      setSegErr((e as Error).message);
    }
  }, [projectId, detail.id]);

  const segJobSig = Object.values(jobs)
    .filter((j) => j.adapter_id === "ops.preview.render")
    .map((j) => `${j.id}:${j.status}`).join("|");
  const segSigSeen = useRef(false);
  useEffect(() => {
    if (!segSigSeen.current) { segSigSeen.current = true; return; }
    void refreshSegmentRows();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [segJobSig]);

  /* P-4 — push the mode/profile selection into the coordinator. */
  useEffect(() => {
    const c = coord();
    c.setRenderedMode(renderedMode);
    void c.requestFrame(useApp.getState().editFrame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renderedMode]);
  useEffect(() => {
    const c = coord();
    // null store selection = the recommended default (p720) — an
    // explicit quality, never an any-profile substitution.
    c.setSegmentProfile(segmentProfile ?? "p720");
    void c.requestFrame(useApp.getState().editFrame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [segmentProfile]);

  /* Deletes commit synchronously (no job) — every governed commit
   * bumps the project revision, so it is the honest refresh trigger
   * that also covers proxy-lane mutations outside job tracking. */
  const projectRev = useApp(
    (s) => s.currentProject()?.revision ?? 0);
  useEffect(() => {
    void refreshProxyRows();
    void refreshSegmentRows();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectRev]);

  /* P-3 — representation switching: the store selection is pushed into
   * the coordinator; pooled sources recycle and the SAME logical
   * timeline frame repaints (frame/geometry identity unchanged). */
  useEffect(() => {
    const c = coord();
    c.setSourceProfile(proxyProfile);
    void c.requestFrame(useApp.getState().editFrame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proxyProfile]);

  const onSourceChange = (v: string) => {
    const t = transportRef.current;
    if (t && t.state === "playing") setEditFrame(t.pause());
    setProxyProfile(v === "original" ? null : v);
  };

  const proxyAction = async (fn: () => Promise<unknown>) => {
    setProxyErr(null);
    try {
      await fn();
      await refreshProxyRows();
    } catch (e) {
      setProxyErr((e as Error).message);
    }
  };
  const revisionOf = () =>
    useApp.getState().currentProject()?.revision ?? 0;
  const onProxyGenerate = (assetId: string, profile: string,
                           regen: boolean) =>
    void proxyAction(() => commitCommand(projectId, revisionOf(),
      "asset.proxy.generate",
      { asset_id: assetId, profile, regenerate: regen }));
  const onProxyDelete = (proxyId: string) =>
    void proxyAction(() => commitCommand(projectId, revisionOf(),
      "asset.proxy.delete", { proxy_id: proxyId }));
  const onProxyCancel = (jobId: string) =>
    void proxyAction(() =>
      apiFetch(`/api/jobs/${jobId}/cancel`, { method: "POST" }));

  /* P-4 — one governed render request covering the playhead (bounded
   * window, selected profile). The command previews+commits; job
   * progress rides the jobs store and the row list polls to ready. */
  const onRenderSegment = () => {
    setSegErr(null); setSegBusy(true);
    /* The backend admits the renderable (visible-lane) program only —
     * an audio tail beyond the last picture frame must never reach
     * the request. */
    const start = Math.max(0, Math.min(editFrame, visualEnd - 1));
    const stop = Math.min(visualEnd, start + SEGMENT_FRAMES);
    void requestSegment(projectId, detail.id, start, stop, {
      profile: segmentProfile ?? "p720",
      revision: revisionOf(),
    }).then(() => pollSegments(projectId, detail.id, 300_000,
      (rows) => {
        setSegments(rows);
        void coordRef.current?.refreshSegments(rows);
      })).then(() => refreshSegmentRows())
      .catch((e) => setSegErr((e as Error).message))
      .finally(() => setSegBusy(false));
  };
  const onClearSegments = () => {
    setSegErr(null); setSegBusy(true);
    void clearSegments(projectId, detail.id, revisionOf())
      .then(() => refreshSegmentRows())
      .catch((e) => setSegErr((e as Error).message))
      .finally(() => setSegBusy(false));
  };
  const onRenderedModeChange = (on: boolean) => {
    const t = transportRef.current;
    if (t && t.state === "playing") setEditFrame(t.pause());
    setRenderedMode(on);
  };
  // Honest coverage status for the current frame + selected profile.
  const covering = coveringSegment(
    segments, editFrame, segmentProfile ?? "p720");
  const segInFlight = segments.filter((s) => s.status === "generating");

  /* Attach whenever the committed detail identity or revision changes —
   * the coordinator binds the exact revision; obsolete work is dropped
   * by its generation. */
  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;
    transportRef.current?.dispose();
    transportRef.current = null;
    const ctx = cv.getContext("2d") as unknown as Ctx2d | null;
    const c = coord();
    void c.attach(ctx, detail, projectId).then(() => {
      setCanvasPx(c.canvasSize);
      const cv2 = canvasRef.current;
      if (cv2 && c.canvasSize.w > 0) {
        cv2.width = c.canvasSize.w;
        cv2.height = c.canvasSize.h;
        void c.requestFrame(useApp.getState().editFrame);
      }
      void refreshProxyRows();
      void refreshSegmentRows();
    });
    return () => {
      transportRef.current?.dispose();
      transportRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail.id, detail.revision, projectId]);

  /* Unmount: full disposal — elements, URLs, timers, callbacks. */
  useEffect(() => () => {
    transportRef.current?.dispose();
    coordRef.current?.dispose();
    coordRef.current = null;
  }, []);

  /* Acceptance hook — same read-only surface convention as the
   * N2-F audio preview (`__n2fPreview`): the installed CDP driver
   * verifies decoded frames through it. */
  useEffect(() => {
    const w = window as unknown as Record<string, unknown>;
    w.__p1Preview = {
      coord: () => coordRef.current,
      transport: () => transportRef.current,
      engine: () => getEngine(),
      canvas: () => canvasRef.current,
      detail: () => detail,
      state: () => coord().state,
      fidelity: () => coord().fidelity,
      frame: () => useApp.getState().editFrame,
      requestFrame: (n: number) => coord().requestFrame(n),
      composite: () => coord().currentOps.map(
        (o) => `${o.clipId}:${o.frameIdx}`).join(","),
    };
    return () => { delete w.__p1Preview; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail.id]);

  const badge = STATE_BADGE[state];
  const end = coord().programEndFrames;
  const visualEnd = detail ? visualProgramEnd(detail) : 0;

  /* P-3 — video assets used by this timeline (the only proxy-eligible
   * set) and the honest per-profile availability counts for the
   * selector labels. */
  const assetMeta = coordRef.current?.assetMeta ?? {};
  const videoAssetIds = [...new Set(
    detail.clips.map((c) => c.source_asset_id)
      .filter((id) => assetMeta[id]?.kind === "video"))];
  const profileStatus = (pid: string): string => {
    if (!videoAssetIds.length) return "";
    const ready = videoAssetIds.filter((id) =>
      proxies.some((p) => p.asset_id === id && p.profile === pid
        && p.status === "ready" && p.file_url)).length;
    const busy = videoAssetIds.some((id) =>
      proxies.some((p) => p.asset_id === id && p.profile === pid
        && p.status === "generating"));
    return `${ready}/${videoAssetIds.length}`
      + (busy ? " · generating" : "");
  };

  /* External scrub coherence (Package D shared playhead): the ruler,
   * Guided Edit stepper and Animation keyframe nav all move editFrame
   * without the transport — the composite must follow. Transport-
   * originated onSeek writes land at the same frame and no-op. */
  useEffect(() => {
    const t = transportRef.current;
    if (!t || t.state === "playing") return;
    if (t.frame() === editFrame) return;
    void t.seek(editFrame);
  }, [editFrame]);

  const onPlay = () => void transport().play(editFrame);
  const onPause = () => setEditFrame(transport().pause());
  const onStop = () => { transport().stop(); };
  const onStep = (d: number) => void transport().step(d);

  return (
    <div className="rounded border border-line bg-panel p-2"
      data-testid="preview-player">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1" role="group"
          aria-label="Video preview transport">
          <button aria-label="Previous frame"
            disabled={tstate === "playing"}
            onClick={() => onStep(-1)}
            className="rounded border border-line px-1.5 py-0.5 text-[11px] text-muted hover:text-fg disabled:opacity-40">⏮</button>
          {tstate !== "playing" ? (
            <button aria-label="Play preview" onClick={onPlay}
              disabled={state === "loading" || state === "unavailable"
                || state === "failed" || end === 0}
              className="rounded border border-line px-2 py-0.5 text-[11px] text-muted hover:text-teal disabled:opacity-40">▶</button>
          ) : (
            <button aria-label="Pause preview" onClick={onPause}
              className="rounded border border-line px-2 py-0.5 text-[11px] text-teal hover:text-fg">⏸</button>
          )}
          <button aria-label="Stop preview" onClick={onStop}
            disabled={tstate === "idle"}
            className="rounded border border-line px-1.5 py-0.5 text-[11px] text-muted hover:text-fg disabled:opacity-40">⏹</button>
          <button aria-label="Next frame"
            disabled={tstate === "playing"}
            onClick={() => onStep(1)}
            className="rounded border border-line px-1.5 py-0.5 text-[11px] text-muted hover:text-fg disabled:opacity-40">⏭</button>
        </div>
        <span className="text-[11px] text-faint" data-testid="preview-tc">
          {fmtTc(editFrame, detail)}
        </span>
        <span className={`text-[10px] ${badge.cls}`}
          data-testid="preview-state">{badge.label}</span>
        <span className="text-[10px] text-faint"
          data-testid="preview-fidelity"
          title="Interactive preview composes the canonical transform on decoded source frames — approximate rasterization; final export is the independent authority">
          {fidelity}
        </span>
        {diags.length > 0 && (
          <span className="text-[10px] text-amber cursor-help"
            data-testid="preview-diags" title={diags.join("\n")}>
            {diags.length} notice{diags.length === 1 ? "" : "s"}
          </span>
        )}
        {videoAssetIds.length > 0 && (
          <>
            <select aria-label="Preview source"
              data-testid="preview-source"
              className="rounded border border-line bg-panel px-1 py-0.5 text-[10px] text-muted"
              value={proxyProfile ?? "original"}
              onChange={(e) => onSourceChange(e.target.value)}
              title="Decoded representation for the interactive preview. Final export always uses original media.">
              <option value="original">Original</option>
              {PROXY_PROFILES.map((p) => (
                <option key={p.id} value={p.id}>
                  {`Proxy ${p.label} — ${profileStatus(p.id)}`}
                </option>
              ))}
            </select>
            <button data-testid="proxy-panel-toggle"
              onClick={() => setProxyPanel((v) => !v)}
              className="rounded border border-line px-1.5 py-0.5 text-[10px] text-muted hover:text-fg"
              title="Source-proxy lifecycle: generate, monitor, cancel, regenerate, delete">
              proxies
            </button>
          </>
        )}
        {end > 0 && (
          <>
            <button data-testid="rendered-mode-toggle"
              onClick={() => onRenderedModeChange(!renderedMode)}
              className={`rounded border px-1.5 py-0.5 text-[10px] ${
                renderedMode
                  ? "border-teal text-teal"
                  : "border-line text-muted hover:text-fg"}`}
              title="Rendered preview: serve engine-rendered segments for covered frames (spatial paths, cameras and every committed effect included — the interactive composite stays the uncovered fallback)">
              rendered
            </button>
            {renderedMode && (
              <>
                <select aria-label="Preview quality"
                  data-testid="segment-profile"
                  className="rounded border border-line bg-panel px-1 py-0.5 text-[10px] text-muted"
                  value={segmentProfile ?? "p720"}
                  onChange={(e) => setSegmentProfile(
                    e.target.value === "p720" ? null : e.target.value)}
                  title="Segment quality — Balanced 720p is the recommended default; Fast/High are explicit overrides. Final export is unaffected.">
                  {SEGMENT_PROFILES.map((p) => (
                    <option key={p.id} value={p.id}>{p.label}</option>
                  ))}
                </select>
                <button data-testid="render-segment"
                  disabled={segBusy || visualEnd === 0}
                  onClick={onRenderSegment}
                  className="rounded border border-line px-1.5 py-0.5 text-[10px] text-muted hover:text-teal disabled:opacity-40"
                  title={`Render frames ${Math.max(0, Math.min(editFrame, visualEnd - 1))}–${Math.min(visualEnd, Math.max(0, Math.min(editFrame, visualEnd - 1)) + SEGMENT_FRAMES)} (bounded request — governed command)`}>
                  {segBusy ? "working…" : "render"}
                </button>
                {segments.length > 0 && (
                  <button data-testid="clear-segments"
                    disabled={segBusy}
                    onClick={onClearSegments}
                    className="rounded border border-line px-1.5 py-0.5 text-[10px] text-muted hover:text-red disabled:opacity-40"
                    title="Clear every rendered segment of this timeline (derived media only — originals are never touched)">
                    clear
                  </button>
                )}
                <span className="text-[10px] text-faint"
                  data-testid="segment-status">
                  {covering
                    ? `covered · ${covering.profile} · `
                      + `${covering.start_frame}–${covering.end_frame}`
                    : segInFlight.length
                      ? `${segInFlight.length} rendering…`
                      : "uncovered"}
                </span>
                {segStorage && (
                  <span className="text-[10px] text-faint"
                    data-testid="segment-storage">
                    {fmtBytes(segStorage.used)} / {fmtBytes(segStorage.quota)}
                  </span>
                )}
              </>
            )}
          </>
        )}
      </div>
      <div className="mt-2 flex justify-center bg-black/60 rounded overflow-hidden">
        {canvasPx.w > 0 ? (
          <canvas ref={canvasRef} data-testid="preview-canvas"
            style={{ width: "100%", maxWidth: 480, height: "auto",
              aspectRatio: `${canvasPx.w} / ${canvasPx.h}` }} />
        ) : (
          <canvas ref={canvasRef} data-testid="preview-canvas"
            className="w-full max-w-[480px] aspect-video" />
        )}
      </div>
      <div className="mt-1 text-[10px] text-faint">
        frame {editFrame} / {end}
        <span className="ml-2 hidden sm:inline">
          — decoded committed frames; pending edits are not shown
        </span>
        {proxyProfile && (
          <span className="ml-2 text-amber" data-testid="proxy-note">
            — proxy {proxyProfile} selected; export uses originals
          </span>
        )}
        {renderedMode && (
          <span className="ml-2 text-teal" data-testid="rendered-note">
            — rendered segments serve covered frames; export is unaffected
          </span>
        )}
        {segErr && (
          <span className="ml-2 text-red" data-testid="segment-error"
            title={segErr}>{segErr}</span>
        )}
      </div>
      {proxyPanel && (
        <div className="mt-2 rounded border border-line bg-black/20 p-2"
          data-testid="proxy-panel">
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="text-[10px] text-muted">
              Source proxies — regenerable preview media; excluded from
              backups, timeline data and final export.
            </span>
            {proxyStorage && (
              <span className="text-[10px] text-faint"
                data-testid="proxy-storage">
                {fmtBytes(proxyStorage.used)} / {fmtBytes(proxyStorage.quota)} cap
              </span>
            )}
          </div>
          {proxyErr && (
            <div className="mb-1 text-[10px] text-red"
              data-testid="proxy-error">{proxyErr}</div>)}
          {videoAssetIds.length === 0 && (
            <div className="text-[10px] text-faint">
              No video assets in this timeline.</div>)}
          {videoAssetIds.map((aid) => (
            <div key={aid} className="mb-1"
              data-testid={`proxy-asset-${aid.slice(-6)}`}>
              <div className="text-[10px] text-fg">
                {assetMeta[aid]?.name ?? aid}
              </div>
              {PROXY_PROFILES.map((p) => {
                const row = proxies.find(
                  (r) => r.asset_id === aid && r.profile === p.id);
                const job = row?.job_id ? jobs[row.job_id] : undefined;
                const active = !!job && (job.status === "queued"
                  || job.status === "running");
                return (
                  <div key={p.id}
                    className="ml-2 flex flex-wrap items-center gap-2 py-0.5 text-[10px]">
                    <span className="w-28 text-muted">
                      {p.label}{p.id === "p720" ? " · recommended" : ""}
                    </span>
                    <span className="w-44 text-faint"
                      data-testid={
                        `proxy-status-${aid.slice(-6)}-${p.id}`}>
                      {row ? row.status : "none"}
                      {row?.status === "ready" && row.byte_size != null
                        ? ` · ${fmtBytes(row.byte_size)}` : ""}
                      {row?.status === "ready" && row.width && row.height
                        ? ` · ${row.width}×${row.height}` : ""}
                      {active && job
                        ? ` · ${Math.round((job.progress || 0) * 100)}%`
                        : ""}
                    </span>
                    {active && job ? (
                      <button
                        onClick={() => onProxyCancel(job.id)}
                        className="rounded border border-line px-1.5 py-0.5 text-muted hover:text-red">
                        Cancel
                      </button>
                    ) : (
                      <button
                        onClick={() => onProxyGenerate(aid, p.id, !!row)}
                        className="rounded border border-line px-1.5 py-0.5 text-muted hover:text-teal"
                        title={row
                          ? "Regenerate (new generation job)"
                          : "Generate (governed command)"}>
                        {row ? "Regenerate" : "Generate"}
                      </button>
                    )}
                    {row && !active && (
                      <button
                        onClick={() => onProxyDelete(row.id)}
                        className="rounded border border-line px-1.5 py-0.5 text-muted hover:text-red">
                        Delete
                      </button>
                    )}
                    {row?.error && (
                      <span className="text-[10px] text-red"
                        title={row.error}>{row.error}</span>)}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
