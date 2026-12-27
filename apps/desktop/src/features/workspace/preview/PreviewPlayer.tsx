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
import type { TimelineDetail } from "../../../api/types";
import { useApp } from "../../../stores/appStore";
import { fmtTc } from "../timelineMath";
import { AudioPreviewEngine } from "../audioPreview";
import {
  PreviewCoordinator, type FidelityLabel, type PreviewState,
} from "./coordinator";
import { PreviewTransport, type TransportState } from "./transport";
import type { Ctx2d } from "./compositor";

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
      </div>
    </div>
  );
}
