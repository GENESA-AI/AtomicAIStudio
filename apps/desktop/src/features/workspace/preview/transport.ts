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
import { VideoFrameSource } from "./frameSource";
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
  /** P-4 — the rendered segment element playing the composite, when
   * the playhead sits inside a served interval. */
  private playingSeg: HTMLVideoElement | null = null;
  private playingSegId: string | null = null;
  private segReqPending = false;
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
      this.syncSegmentPlayback(f);
    }
    this.correctDrift();
    this.rafId = this.raf(this.tick);
  };

  /** P-4 — keep the covering segment element playing, and ONLY it:
   * a rendered segment is the whole composite — per-clip videos must
   * not also play beneath it (that would double-decode). A boundary
   * crossing swaps elements; an uncovered span pauses the segment and
   * lets the interactive sources run. */
  private syncSegmentPlayback(n: number): void {
    const row = this.coord.segmentRowFor(n);
    const el = row ? this.coord.segmentEl(n) : null;
    /* A covering segment row whose element was never decoded —
     * segSources only materialise through requestFrame, which nothing
     * calls during pure playback. Request once, then re-sync: the
     * covering element is the composite — clips must not run beneath. */
    if (row && !el) {
      if (!this.segReqPending) {
        this.segReqPending = true;
        void this.coord.requestFrame(n)
          .catch(() => { /* retried next tick */ })
          .then(() => {
            this.segReqPending = false;
            if (this._state === "playing")
              this.syncSegmentPlayback(this.frame());
          });
      }
      return;
    }
    if (el && row && this.playingSeg !== el) {
      this.stopClipVideos();
      const pos = (n - row.start_frame) * row.fps_den / row.fps_num;
      try { el.currentTime = pos; } catch { /* out-of-range ok */ }
      el.playbackRate = 1.0;
      el.play().catch(() => { /* keep-warm failed — frames still draw */ });
      this.playingSeg = el;
      this.playingSegId = row.id;
      return;
    }
    if (!el) {
      if (this.playingSeg) {
        try { this.playingSeg.pause(); } catch { /* */ }
        this.playingSeg = null;
        this.playingSegId = null;
      }
      // Uncovered region — clip videos resume under the playhead.
      this.startClipVideos(n);
    }
  }

  private stopClipVideos(): void {
    for (const v of this.playing) { try { v.pause(); } catch { /* */ } }
    this.playing = [];
  }

  /** Start the interactive sources presenting at frame n (uncovered
   * playback). Mirrors play()'s per-clip loop. The guard is on the
   * CURRENT op set, not on `playing.length` — stale entries (disposed
   * pool elements, paused elements whose play() was rejected) must not
   * suppress the requestFrame that decodes a fresh region's ops. */
  private startClipVideos(n: number): void {
    // Drop pool-disposed handles (el.remove() → isConnected false).
    this.playing = this.playing.filter((v) => v.isConnected);
    const clipOps = this.coord.currentOps.filter(
      (o) => o.kind === "clip");
    const allLive = clipOps.length > 0 && clipOps.every((o) => {
      const s = this.coord.source(o.clipId);
      if (s instanceof VideoFrameSource) {
        const el = s.element();
        return !!el && !el.paused && this.playing.includes(el);
      }
      /* Static sources need no playing element — the cached
       * drawable paints them. */
      return this.coord.hasDrawable(o.clipId);
    });
    if (allLive) return; // every covering element already running
    void this.coord.requestFrame(n).then(() => {
      if (this._state !== "playing") return;
      for (const op of this.coord.currentOps) {
        if (op.kind !== "clip") continue;
        const el = this.coord.videoEl(op.clipId);
        if (!el || !el.paused) continue;
        el.currentTime = op.seekS;
        el.playbackRate = 1.0;
        el.play().then(() => this.playing.push(el))
          .catch(() => { /* decode keep-warm failed */ });
      }
    });
  }

  /** Drift correction: each playing video's mediaTime should sit at the
   * expected source position; a video drifting past DRIFT_FRAMES is
   * re-seeked to its mapped frame. */
  private correctDrift(): void {
    const n = this.frame();
    // P-4 — segment playback: expected position is (n − origin)/fps.
    const segRow = this.coord.segmentRowFor(n);
    if (this.playingSeg && segRow && this.playingSegId === segRow.id) {
      const el = this.playingSeg;
      if (!el.paused && !el.seeking) {
        const expect = (n - segRow.start_frame)
          * segRow.fps_den / segRow.fps_num;
        if (Math.abs(el.currentTime - expect)
            > DRIFT_FRAMES * segRow.fps_den / segRow.fps_num) {
          el.currentTime = expect;
        }
      }
      return; // the segment IS the composite — nothing else to correct
    }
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
    // repeat play re-decodes nothing. play() is bounded: a pending
    // AudioContext resume must not wedge the transport — the monotonic
    // clock carries the playhead until audio lands.
    const eng = this.getEngine();
    if (eng) {
      try {
        await eng.load(this.detail, this.projectId);
        await Promise.race([eng.play(this.baseS),
          new Promise<void>((r) => setTimeout(r, 4000))]);
      } catch { /* audio-less ok — monotonic clock is the fallback */ }
    }
    // Videos under the playhead begin playing from their mapped
    // point — or the covering segment plays the whole composite.
    // play() is keep-warm, never awaited: a pending media promise
    // (e.g. WebView2 deferring until canplay) must not block the
    // transport — the repaint loop draws frames either way.
    const segRow = this.coord.segmentRowFor(f);
    if (segRow) {
      const el = this.coord.segmentEl(f);
      if (el) {
        el.currentTime = (f - segRow.start_frame)
          * segRow.fps_den / segRow.fps_num;
        el.playbackRate = 1.0;
        el.play().catch(() => { /* keep-warm failed — frames still draw */ });
        this.playingSeg = el;
        this.playingSegId = segRow.id;
      }
    } else {
      for (const op of this.coord.currentOps) {
        if (op.kind !== "clip") continue;
        const el = this.coord.videoEl(op.clipId);
        if (!el) continue;
        el.currentTime = op.seekS;
        el.playbackRate = 1.0;
        el.play().catch(() => { /* decode keep-warm failed — frames still draw */ });
        this.playing.push(el);
      }
    }
    this.setState("playing");
    this.rafId = this.raf(this.tick);
  }

  private pauseInternal(): number {
    this.stopClipVideos();
    if (this.playingSeg) {
      try { this.playingSeg.pause(); } catch { /* */ }
      this.playingSeg = null;
      this.playingSegId = null;
    }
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
    if (this.playingSeg) {
      try { this.playingSeg.pause(); } catch { /* */ }
      this.playingSeg = null;
      this.playingSegId = null;
    }
  }
}
