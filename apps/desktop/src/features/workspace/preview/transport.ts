/**
 * AVEP-P1-I12 — playback transport (Package D/E).
 *
 * Clock authority: the existing audio preview engine when its plan has
 * audible clips (the qualified audio transport); otherwise a monotonic
 * wall clock anchored at play start. The playhead is always
 * floor(clock · fps) — audio never drops; video frames drop freely.
 *
 * During playback each active video element PLAYS at rate 1.0 (source
 * position advances src_fps/s = tl frame rate × source ratio — matched
 * by construction); drift is corrected by seeking when the presented
 * mediaTime leaves a ±DRIFT_FRAMES window. Rapid seeks supersede —
 * last request always wins (coordinator generation).
 */
import type { AudioPreviewEngine } from "../audioPreview";
import type { PreviewCoordinator } from "./coordinator";
import { sourceMapping } from "./frameMap";
import type { TimelineDetail } from "../../../api/types";

export type TransportState =
  | "idle" | "playing" | "paused" | "buffering" | "ended";

/** Presented-video drift tolerance before a corrective seek. */
export const DRIFT_FRAMES = 1.5;

export interface TransportHooks {
  onSeek?: (frame: number) => void;
  onState?: (s: TransportState) => void;
  /** rAF substitute for tests. */
  raf?: (cb: () => void) => number;
  caf?: (id: number) => void;
  now?: () => number;
}

export class PreviewTransport {
  private _state: TransportState = "idle";
  private rafId: number | null = null;
  private anchorS = 0;          // wall-clock anchor (silent fallback)
  private baseS = 0;            // timeline position at play start
  private playing: HTMLVideoElement[] = [];
  private lastFrame = -1;
  private disposed = false;

  constructor(
    private coord: PreviewCoordinator,
    private detail: TimelineDetail,
    private projectId: string,
    /** Resolves the CURRENT engine each call — the owning surface may
     * dispose and lazily rebuild it across revisions. */
    private getEngine: () => AudioPreviewEngine | null,
    private hooks: TransportHooks = {},
  ) {}

  get state(): TransportState { return this._state; }
  private now(): number { return (this.hooks.now?.() ?? performance.now()) / 1000; }
  private raf(cb: () => void) {
    return (this.hooks.raf ?? ((f) => requestAnimationFrame(f)))(cb);
  }
  private caf(id: number) {
    (this.hooks.caf ?? ((i) => cancelAnimationFrame(i)))(id);
  }
  private setState(s: TransportState) {
    if (this._state === s) return;
    this._state = s; this.hooks.onState?.(s);
  }

  private fps(): number {
    return this.detail.fps_num / this.detail.fps_den;
  }
  private end(): number { return this.coord.programEndFrames; }

  private live = false; // position advances only while playing

  /** Timeline seconds of the transport position. Audio engine is the
   * authority when it is actually playing; else the monotonic anchor —
   * frozen at baseS when the transport isn't running. */
  positionS(): number {
    const eng = this.getEngine();
    if (eng && eng.state === "playing") return eng.positionS();
    if (!this.live) return this.baseS;
    return this.baseS + (this.now() - this.anchorS);
  }

  frame(): number {
    return Math.floor(this.positionS() * this.fps());
  }

  private tick = () => {
    if (this.disposed) return;
    const end = this.end();
    let f = Math.floor(this.positionS() * this.fps());
    if (f >= end) {
      this.pauseInternal();
      void this.coord.requestFrame(end);
      this.setState("ended");
      this.hooks.onSeek?.(end);
      return;
    }
    if (f !== this.lastFrame) {
      this.lastFrame = f;
      this.coord.repaintPresented(f);
      this.hooks.onSeek?.(f);
    }
    this.correctDrift();
    this.rafId = this.raf(this.tick);
  };

  /** Drift correction: each playing video's mediaTime should sit at the
   * expected source position; a video drifting past DRIFT_FRAMES is
   * re-seeked to its mapped frame. */
  private correctDrift(): void {
    const n = this.frame();
    for (const op of this.coord.currentOps) {
      if (op.kind !== "clip") continue;
      const el = this.coord.videoEl(op.clipId);
      if (!el || el.paused || el.seeking) continue;
      const clip = this.detail.clips.find((c) => c.id === op.clipId)!;
      const map = sourceMapping(clip, this.detail, n);
      if (!map) continue;
      const expect = map.srcPos.num / map.srcPos.den
        * clip.src_fps_den / clip.src_fps_num;
      if (Math.abs(el.currentTime - expect)
          > DRIFT_FRAMES * clip.src_fps_den / clip.src_fps_num) {
        el.currentTime = map.seekS;
      }
    }
  }

  /** Start playback from timeline frame f. */
  async play(f: number): Promise<void> {
    const fps = this.fps();
    const end = this.end();
    if (f >= end) f = 0;
    // Static composite at the start frame first — the picture lands
    // before audio/video motion.
    await this.coord.requestFrame(f);
    if (this.disposed) return;
    this.baseS = f / fps;
    this.anchorS = this.now();
    this.live = true;
    this.lastFrame = f;
    // Audio engine authority when it can play — load() is keyed, so a
    // repeat play re-decodes nothing.
    const eng = this.getEngine();
    if (eng) {
      try {
        await eng.load(this.detail, this.projectId);
        await eng.play(this.baseS);
      } catch { /* audio-less ok — monotonic clock is the fallback */ }
    }
    // Videos under the playhead begin playing from their mapped point.
    for (const op of this.coord.currentOps) {
      if (op.kind !== "clip") continue;
      const el = this.coord.videoEl(op.clipId);
      if (!el) continue;
      el.currentTime = op.seekS;
      el.playbackRate = 1.0;
      try { await el.play(); this.playing.push(el); }
      catch { /* decode keep-warm failed — frames still draw */ }
    }
    this.setState("playing");
    this.rafId = this.raf(this.tick);
  }

  private pauseInternal(): number {
    for (const el of this.playing) { try { el.pause(); } catch { /* */ } }
    this.playing = [];
    const pos = this.positionS();
    this.live = false;
    const eng = this.getEngine();
    if (eng?.state === "playing") {
      const p = eng.pause();
      this.baseS = p; this.anchorS = this.now();
      return p;
    }
    this.baseS = pos; this.anchorS = this.now();
    return pos;
  }

  pause(): number {
    if (this._state !== "playing") return this.frame();
    if (this.rafId !== null) { this.caf(this.rafId); this.rafId = null; }
    const pos = this.pauseInternal();
    this.setState("paused");
    return Math.floor(pos * this.fps());
  }

  stop(): void {
    if (this.rafId !== null) { this.caf(this.rafId); this.rafId = null; }
    this.pauseInternal();
    this.getEngine()?.stop();
    this.lastFrame = 0;
    this.baseS = 0; this.anchorS = this.now();
    this.setState("idle");
    this.hooks.onSeek?.(0);
    void this.coord.requestFrame(0);
  }

  /* Seeks serialize: a request arriving while one runs replaces the
   * pending one (latest wins) — engine loads, auditions and element
   * seeks never race each other, which would storm the media
   * pipeline. The playhead itself updates synchronously below. */
  private pendingSeek: { frame: number; audition: boolean } | null = null;
  private seekRunner: Promise<void> | null = null;

  /** Seek — verified frame decode (P-1 path). `audition` plays the
   * established bounded audio window; frame-steps pass false so
   * stepping stays silent. */
  async seek(frame: number, audition = true): Promise<void> {
    const f = Math.max(0, Math.min(frame, this.end()));
    this.lastFrame = f;
    this.baseS = f / this.fps(); this.anchorS = this.now();
    this.pendingSeek = this.pendingSeek
      ? { frame: f, audition: this.pendingSeek.audition || audition }
      : { frame: f, audition };
    if (this.seekRunner) { await this.seekRunner; return; }
    this.seekRunner = this.drainSeeks();
    await this.seekRunner;
  }

  private async drainSeeks(): Promise<void> {
    try {
      while (this.pendingSeek && !this.disposed) {
        const req = this.pendingSeek;
        this.pendingSeek = null;
        await this.doSeek(req.frame, req.audition,
          () => this.pendingSeek !== null);
      }
    } finally {
      this.seekRunner = null;
    }
  }

  private async doSeek(f: number, audition: boolean,
                       superseded: () => boolean): Promise<void> {
    if (superseded()) return;
    const s = f / this.fps();
    const eng = this.getEngine();
    if (eng) {
      try {
        if (eng.state === "playing") {
          await eng.scrubTo(s);
        } else if (audition) {
          await eng.load(this.detail, this.projectId);
          if (!superseded()) await eng.auditionOnce(s);
        }
      } catch { /* */ }
    }
    if (superseded()) return;
    await this.coord.requestFrame(f);
    this.hooks.onSeek?.(f);
  }

  /** Frame-step (paused semantics) — verified decoded frame, silent. */
  async step(delta: number): Promise<void> {
    if (this._state === "playing") this.pause();
    await this.seek(this.frame() + delta, false);
  }

  dispose(): void {
    this.disposed = true;
    if (this.rafId !== null) { this.caf(this.rafId); this.rafId = null; }
    for (const el of this.playing) { try { el.pause(); } catch { /* */ } }
    this.playing = [];
  }
}
