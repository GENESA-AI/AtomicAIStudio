/**
 * AVEP-P1-I12 — frame sources: bounded, revision-verified decoded
 * frames for the interactive composite.
 *
 * A video source is a muted <video> fed by an authenticated object URL
 * (`fetchAssetObjectUrl` — the token stays in the request header).
 * Frame identity is NEVER inferred from `seeked`/`currentTime` alone
 * (R01): when `requestVideoFrameCallback` is available the presented
 * frame's `mediaTime` is verified inside the expected presentation
 * window; otherwise the source is marked `verified=false` and the
 * coordinator surfaces the 'interactive (unverified mapping)' label.
 */
import {
  fetchAssetObjectUrl, fetchProxyObjectUrl, fetchSegmentObjectUrl,
} from "../../../api/client";

export interface Drawable {
  /** CanvasImageSource for ctx.drawImage — element or frame. */
  draw: CanvasImageSource | null;
  w: number;
  h: number;
}

export interface FrameResult {
  ok: boolean;
  /** Presented-frame verification status. */
  verified: boolean;
  reason?: string;
  drawable?: Drawable;
}

const SEEK_TIMEOUT_MS = 2000;
/** Presented-frame acceptance slack — mediaTime must land inside
 * [winLo, winHi) widened by half a frame to absorb clock jitter; the
 * window itself is frame-exact. */
const VERIFY_SLACK_FRAMES = 0.5;

type RVFCMeta = { mediaTime?: number; presentedFrames?: number };
type VFCVideo = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: (n: number, m: RVFCMeta) => void) => number;
};

export const rvfcSupported = (): boolean =>
  typeof HTMLVideoElement !== "undefined"
  && typeof (HTMLVideoElement.prototype as VFCVideo)
    .requestVideoFrameCallback === "function";

export class VideoFrameSource {
  private el: VFCVideo | null = null;
  private url: string | null = null;
  private readyP: Promise<void> | null = null;
  private lastSeek = 0;
  /** Did the last seek complete inside its verified window? */
  verified = false;
  /** Set by the owner: invoked when a seek that outlived the fast-
   * `seeked` bound finally lands while its request is still current —
   * the composite must repaint so the element's real presented frame
   * reaches the canvas rather than a frozen pre-seek draw. */
  latePresent: (() => void) | null = null;

  constructor(
    readonly projectId: string,
    readonly assetId: string,
    readonly fpsNum: number,
    readonly fpsDen: number,
    /** P-3 — when set, the element decodes this proxy row's blob
     * instead of the source asset. Frame identity is unchanged: the
     * proxy contract binds source frame N to proxy frame N (same
     * fps, PTS passthrough), so the same fpsNum/fpsDen and the same
     * presentation windows apply. */
    readonly proxyId: string | null = null,
  ) {}

  /** The decode tier this source binds — rep-flip retention keys on
   * it (a pooled element of the other tier stays warm but must never
   * present). */
  get rep(): "original" | "proxy" {
    return this.proxyId ? "proxy" : "original";
  }

  /** Load bytes + metadata once. */
  prepare(): Promise<void> {
    if (this.readyP) return this.readyP;
    this.readyP = (async () => {
      const url = this.proxyId
        ? await fetchProxyObjectUrl(this.projectId, this.proxyId)
        : await fetchAssetObjectUrl(this.projectId, this.assetId);
      this.url = url;
      const el = document.createElement("video") as VFCVideo;
      el.muted = true;
      el.playsInline = true;
      el.preload = "auto";
      // rVFC only fires for elements that composite — park offscreen.
      el.style.cssText = "position:fixed;left:-10000px;top:0;"
        + "width:2px;height:2px;opacity:0;pointer-events:none";
      el.setAttribute("aria-hidden", "true");
      el.setAttribute("data-testid", this.proxyId
        ? `p1-px-${this.proxyId.slice(-6)}`
        : `p1-src-${this.assetId.slice(-6)}`);
      el.src = url;
      document.body.appendChild(el);
      this.el = el;
      await new Promise<void>((res, rej) => {
        const to = setTimeout(() => rej(new Error(
          "metadata load timed out")), SEEK_TIMEOUT_MS * 3);
        el.onloadedmetadata = () => { clearTimeout(to); res(); };
        el.onerror = () => {
          clearTimeout(to);
          rej(new Error(`media error ${el.error?.code ?? "?"}`));
        };
      });
    })();
    return this.readyP;
  }

  /** Seeks on this element serialize — concurrent callers supersede
   * each other at the gate but never interleave `currentTime` writes
   * and rVFC registrations (that storms the media pipeline). */
  private seekTail: Promise<unknown> = Promise.resolve();

  /** Decode frame `idx` (0-based source frame at fpsNum/fpsDen).
   * Seeks to mid-frame, awaits `seeked`, then — where rVFC exists —
   * verifies the NEXT presented frame's mediaTime inside [winLo,winHi).
   * Returns the drawable + verification status. */
  async frameAt(
    idx: number, winLo: number, winHi: number, gen: number,
    isCurrent: (g: number) => boolean,
  ): Promise<FrameResult> {
    await this.prepare();
    if (!isCurrent(gen)) return { ok: false, verified: false,
      reason: "superseded" };
    const el = this.el;
    if (!el || el.videoWidth <= 0) {
      return { ok: false, verified: false,
        reason: "video element has no decoded dimensions" };
    }
    const run = this.seekTail.then(
      () => this.seekAndVerify(el, idx, winLo, winHi, gen, isCurrent));
    this.seekTail = run.catch(() => { /* tail survives results */ });
    return run;
  }

  private async seekAndVerify(
    el: VFCVideo, idx: number, winLo: number, winHi: number,
    gen: number, isCurrent: (g: number) => boolean,
  ): Promise<FrameResult> {
    if (this.el !== el || !isCurrent(gen)) {
      return { ok: false, verified: false, reason: "superseded" };
    }
    const target = (idx + 0.5) * this.fpsDen / this.fpsNum;
    this.lastSeek++;
    const seq = this.lastSeek;
    /* A seek that outlives the fast-path `seeked` bound still lands
     * later: keep one bounded late listener armed so the eventual
     * presentation reaches the canvas — otherwise the draw below
     * freezes the element's pre-seek frame forever. Superseded seeks
     * and stale generations guard out at fire time. */
    const late = () => {
      if (this.el !== el || !isCurrent(gen) || seq !== this.lastSeek) {
        return;
      }
      this.latePresent?.();
      if (typeof el.requestVideoFrameCallback === "function") {
        el.requestVideoFrameCallback(() => {
          if (this.el === el && isCurrent(gen)
            && seq === this.lastSeek) {
            this.latePresent?.();
          }
        });
      }
    };
    // Register rVFC BEFORE seeking — the callback must already be
    // pending when the post-seek frame presents; registering after
    // 'seeked' misses the only presentation a paused video makes.
    let verifyP: Promise<string | null> | null = null;
    if (typeof el.requestVideoFrameCallback === "function") {
      verifyP = new Promise<string | null>((res) => {
        const to = setTimeout(
          () => res("presented-frame callback never fired — "
            + "frame identity unverified"),
          SEEK_TIMEOUT_MS);
        el.requestVideoFrameCallback!((_n, meta) => {
          clearTimeout(to);
          const mt = meta?.mediaTime;
          const slack = VERIFY_SLACK_FRAMES * this.fpsDen / this.fpsNum;
          res(typeof mt === "number"
            && mt >= winLo - slack && mt < winHi + slack
            ? null : "presented frame outside the expected window");
        });
      });
    }
    el.currentTime = target;
    /* A paused element can hold the just-decoded seek frame tens of
     * seconds before the compositor presents it (E2 measured 27–47s
     * under WebView2 software decode) — the element is technically
     * rendered but parked offscreen so Chromium deprioritizes its
     * first present. Kick one muted play cycle: the pending seeked
     * frame presents immediately, then we pause on it. No audible
     * side effect (elements are always muted); a play() rejection
     * simply leaves the original late-present path armed. */
    if (el.paused) {
      void el.play().then(() => {
        const stop = () => { try { el.pause(); } catch { /* */ } };
        if (typeof el.requestVideoFrameCallback === "function") {
          el.requestVideoFrameCallback(stop);
        } else {
          setTimeout(stop, 150);
        }
      }).catch(() => { /* policy — the seeked frame still lands */ });
    }
    await new Promise<void>((res) => {
      const to = setTimeout(() => {
        el.removeEventListener("seeked", done);
        el.addEventListener("seeked", late, { once: true });
        setTimeout(() => el.removeEventListener("seeked", late),
          SEEK_TIMEOUT_MS * 6);
        res();
      }, SEEK_TIMEOUT_MS);
      const done = () => { clearTimeout(to); res(); };
      el.addEventListener("seeked", done, { once: true });
    });
    if (!isCurrent(gen) || seq !== this.lastSeek) {
      return { ok: false, verified: false, reason: "superseded" };
    }
    // Verification: the presented frame's mediaTime must sit inside
    // the expected window (widened by the declared slack).
    const verifyFail = verifyP ? await verifyP
      : "requestVideoFrameCallback unavailable — frame identity unverified";
    const verified = verifyFail === null;
    if (!isCurrent(gen) || seq !== this.lastSeek) {
      return { ok: false, verified: false, reason: "superseded" };
    }
    this.verified = verified;
    return {
      ok: true, verified,
      reason: verifyFail ?? undefined,
      drawable: { draw: el, w: el.videoWidth, h: el.videoHeight },
    };
  }

  /** Current presented frame without seeking (playback compositing). */
  current(): Drawable | null {
    const el = this.el;
    if (!el || el.videoWidth <= 0) return null;
    return { draw: el, w: el.videoWidth, h: el.videoHeight };
  }

  /** Bounded prewarm (E2-D): fetch + metadata + position near the
   * target WITHOUT verification — the boundary's real requestFrame
   * still verifies identity. The warm seek serializes behind any
   * queued verified work via seekTail; repeat transport ticks are
   * cheap (only a materially different target re-warms). */
  private warmedTo = Number.NaN;
  warm(targetS: number): void {
    if (Number.isFinite(this.warmedTo)
        && Math.abs(this.warmedTo - targetS) < 0.5) return;
    this.warmedTo = targetS;
    void this.prepare().then(() => {
      const el = this.el;
      if (!el) return;
      this.seekTail = this.seekTail.then(() => {
        try { el.currentTime = targetS; } catch { /* range ok */ }
      });
    }).catch(() => { this.warmedTo = Number.NaN; });
  }

  /** Element access for transport (play/drift). */
  element(): VFCVideo | null { return this.el; }

  dispose(): void {
    const el = this.el;
    this.el = null;
    this.readyP = null;
    this.latePresent = null;
    if (el) {
      el.onloadedmetadata = null; el.onerror = null;
      try { el.pause(); } catch { /* */ }
      el.remove();
      el.removeAttribute("src");
      try { el.load(); } catch { /* */ }
    }
    if (this.url) { URL.revokeObjectURL(this.url); this.url = null; }
  }
}

/** P-4 — a rendered preview segment as a frame source. The element
 * decodes one segment row's video-only blob. Frame identity is
 * EXACT and absolute-domain by contract: segment frame index j
 * presents global timeline frame `startFrame + j` (timestamp policy
 * 'tl-frame-indexed' — no clip-local re-anchoring, no fps
 * re-derivation). The same rVFC presented-frame verification applies
 * — the expected window is [j/fps, (j+1)/fps) at the segment's own
 * rate (the timeline timebase — the contract binds equal fps). */
export class SegmentFrameSource {
  private el: VFCVideo | null = null;
  private url: string | null = null;
  private readyP: Promise<void> | null = null;
  private lastSeek = 0;
  verified = false;
  /** Same late-landing repaint hook as `VideoFrameSource`. */
  latePresent: (() => void) | null = null;

  constructor(
    readonly projectId: string,
    readonly timelineId: string,
    readonly segmentId: string,
    /** Absolute tl frame this segment's index 0 presents. */
    readonly startFrame: number,
    readonly fpsNum: number,
    readonly fpsDen: number,
  ) {}

  prepare(): Promise<void> {
    if (this.readyP) return this.readyP;
    this.readyP = (async () => {
      this.url = await fetchSegmentObjectUrl(
        this.projectId, this.timelineId, this.segmentId);
      const el = document.createElement("video") as VFCVideo;
      el.muted = true;
      el.playsInline = true;
      el.preload = "auto";
      el.style.cssText = "position:fixed;left:-10000px;top:0;"
        + "width:2px;height:2px;opacity:0;pointer-events:none";
      el.setAttribute("aria-hidden", "true");
      el.setAttribute("data-testid",
        `p4-seg-${this.segmentId.slice(-6)}`);
      el.src = this.url;
      document.body.appendChild(el);
      this.el = el;
      await new Promise<void>((res, rej) => {
        const to = setTimeout(() => rej(new Error(
          "metadata load timed out")), SEEK_TIMEOUT_MS * 3);
        el.onloadedmetadata = () => { clearTimeout(to); res(); };
        el.onerror = () => {
          clearTimeout(to);
          rej(new Error(`media error ${el.error?.code ?? "?"}`));
        };
      });
    })();
    return this.readyP;
  }

  private seekTail: Promise<unknown> = Promise.resolve();

  /** Decode the segment frame presenting absolute tl frame `n`. */
  async frameAt(
    n: number, gen: number,
    isCurrent: (g: number) => boolean,
  ): Promise<FrameResult> {
    await this.prepare();
    if (!isCurrent(gen)) {
      return { ok: false, verified: false, reason: "superseded" };
    }
    const el = this.el;
    if (!el || el.videoWidth <= 0) {
      return { ok: false, verified: false,
        reason: "segment element has no decoded dimensions" };
    }
    const run = this.seekTail.then(
      () => this.seekAndVerify(el, n, gen, isCurrent));
    this.seekTail = run.catch(() => { /* tail survives results */ });
    return run;
  }

  private async seekAndVerify(
    el: VFCVideo, n: number, gen: number,
    isCurrent: (g: number) => boolean,
  ): Promise<FrameResult> {
    if (this.el !== el || !isCurrent(gen)) {
      return { ok: false, verified: false, reason: "superseded" };
    }
    // Segment-local index — global tl frame minus the segment origin.
    const j = n - this.startFrame;
    const target = (j + 0.5) * this.fpsDen / this.fpsNum;
    const winLo = j * this.fpsDen / this.fpsNum;
    const winHi = (j + 1) * this.fpsDen / this.fpsNum;
    this.lastSeek++;
    const seq = this.lastSeek;
    /* Same late-landing contract as the clip source: a slow `seeked`
     * must still repaint the canvas when it finally lands. */
    const late = () => {
      if (this.el !== el || !isCurrent(gen) || seq !== this.lastSeek) {
        return;
      }
      this.latePresent?.();
      if (typeof el.requestVideoFrameCallback === "function") {
        el.requestVideoFrameCallback(() => {
          if (this.el === el && isCurrent(gen)
            && seq === this.lastSeek) {
            this.latePresent?.();
          }
        });
      }
    };
    let verifyP: Promise<string | null> | null = null;
    if (typeof el.requestVideoFrameCallback === "function") {
      verifyP = new Promise<string | null>((res) => {
        const to = setTimeout(
          () => res("presented-frame callback never fired — "
            + "frame identity unverified"),
          SEEK_TIMEOUT_MS);
        el.requestVideoFrameCallback!((_n, meta) => {
          clearTimeout(to);
          const mt = meta?.mediaTime;
          const slack = VERIFY_SLACK_FRAMES * this.fpsDen / this.fpsNum;
          res(typeof mt === "number"
            && mt >= winLo - slack && mt < winHi + slack
            ? null : "presented frame outside the expected window");
        });
      });
    }
    el.currentTime = target;
    /* Same paused-element presentation starvation as the clip
     * source — a parked offscreen element can sit on the decoded
     * seek frame for tens of seconds. Kick one muted play cycle;
     * pause on the first present. */
    if (el.paused) {
      void el.play().then(() => {
        const stop = () => { try { el.pause(); } catch { /* */ } };
        if (typeof el.requestVideoFrameCallback === "function") {
          el.requestVideoFrameCallback(stop);
        } else {
          setTimeout(stop, 150);
        }
      }).catch(() => { /* policy — the seeked frame still lands */ });
    }
    await new Promise<void>((res) => {
      const to = setTimeout(() => {
        el.removeEventListener("seeked", done);
        el.addEventListener("seeked", late, { once: true });
        setTimeout(() => el.removeEventListener("seeked", late),
          SEEK_TIMEOUT_MS * 6);
        res();
      }, SEEK_TIMEOUT_MS);
      const done = () => { clearTimeout(to); res(); };
      el.addEventListener("seeked", done, { once: true });
    });
    if (!isCurrent(gen) || seq !== this.lastSeek) {
      return { ok: false, verified: false, reason: "superseded" };
    }
    const verifyFail = verifyP ? await verifyP
      : "requestVideoFrameCallback unavailable — frame identity unverified";
    const verified = verifyFail === null;
    if (!isCurrent(gen) || seq !== this.lastSeek) {
      return { ok: false, verified: false, reason: "superseded" };
    }
    this.verified = verified;
    return {
      ok: true, verified,
      reason: verifyFail ?? undefined,
      drawable: { draw: el, w: el.videoWidth, h: el.videoHeight },
    };
  }

  current(): Drawable | null {
    const el = this.el;
    if (!el || el.videoWidth <= 0) return null;
    return { draw: el, w: el.videoWidth, h: el.videoHeight };
  }

  /** Bounded prewarm (E2-D) — position at the segment start so the
   * boundary's first verified frame isn't a cold decode. */
  private warmed = false;
  warm(): void {
    if (this.warmed) return;
    this.warmed = true;
    const t = 0.5 * this.fpsDen / this.fpsNum;
    void this.prepare().then(() => {
      const el = this.el;
      if (!el) return;
      this.seekTail = this.seekTail.then(() => {
        try { el.currentTime = t; } catch { /* range ok */ }
      });
    }).catch(() => { this.warmed = false; });
  }

  element(): VFCVideo | null { return this.el; }

  dispose(): void {
    const el = this.el;
    this.el = null;
    this.readyP = null;
    this.latePresent = null;
    if (el) {
      el.onloadedmetadata = null; el.onerror = null;
      try { el.pause(); } catch { /* */ }
      el.remove();
      el.removeAttribute("src");
      try { el.load(); } catch { /* */ }
    }
    if (this.url) { URL.revokeObjectURL(this.url); this.url = null; }
  }
}

export class ImageFrameSource {
  private img: HTMLImageElement | null = null;
  private url: string | null = null;
  private readyP: Promise<void> | null = null;
  /** Images never seek — declared so the pool's union type carries
   * the late-present contract uniformly; never invoked. */
  latePresent: (() => void) | null = null;

  constructor(
    readonly projectId: string, readonly assetId: string,
  ) {}

  prepare(): Promise<void> {
    if (this.readyP) return this.readyP;
    this.readyP = (async () => {
      const url = await fetchAssetObjectUrl(this.projectId, this.assetId);
      this.url = url;
      const img = new Image();
      img.src = url;
      this.img = img;
      if (img.decode) await img.decode();
      else await new Promise<void>((res, rej) => {
        img.onload = () => res();
        img.onerror = () => rej(new Error("image decode failed"));
      });
    })();
    return this.readyP;
  }

  async frameAt(
    _idx: number, _lo: number, _hi: number, gen: number,
    isCurrent: (g: number) => boolean,
  ): Promise<FrameResult> {
    await this.prepare();
    if (!isCurrent(gen)) return { ok: false, verified: false,
      reason: "superseded" };
    const img = this.img;
    if (!img || !img.complete || img.naturalWidth <= 0) {
      return { ok: false, verified: false,
        reason: "image has no decoded dimensions" };
    }
    return { ok: true, verified: true,
      drawable: { draw: img, w: img.naturalWidth,
        h: img.naturalHeight } };
  }

  /** Prewarm = the same bounded fetch+decode; images never seek. */
  warm(): void { void this.prepare().catch(() => { /* retry later */ }); }

  current(): Drawable | null {
    const img = this.img;
    if (!img || img.naturalWidth <= 0) return null;
    return { draw: img, w: img.naturalWidth, h: img.naturalHeight };
  }

  dispose(): void {
    this.img = null; this.readyP = null;
    if (this.url) { URL.revokeObjectURL(this.url); this.url = null; }
  }
}

export type FrameSource = VideoFrameSource | ImageFrameSource;

/** Bounded LRU pool (Package H): at most `cap` live sources; evicting
 * the least-recently-used disposes element + object URL. Generic over
 * the source kind — clip sources and P-4 segment sources share the
 * mechanics but not the frameAt signature. */
export class SourcePool<T extends { dispose(): void } = FrameSource> {
  private sources = new Map<string, T>();
  private lru: string[] = [];

  constructor(readonly cap: number,
    private readonly make: (id: string) => T) {}

  get(clipId: string): T {
    let s = this.sources.get(clipId);
    if (!s) {
      s = this.make(clipId);
      this.sources.set(clipId, s);
    }
    this.lru = [clipId, ...this.lru.filter((k) => k !== clipId)];
    while (this.lru.length > this.cap) {
      const evict = this.lru.pop()!;
      this.sources.get(evict)?.dispose();
      this.sources.delete(evict);
    }
    return s;
  }

  /** Existing source without creating/touching LRU. */
  peek(clipId: string): T | undefined {
    return this.sources.get(clipId);
  }

  /** Insert an externally built source (bounded prewarm — the
   * factory only knows the CURRENT decode tier; a look-ahead source
   * for the next tier is built by the caller). Same cap eviction. */
  put(clipId: string, s: T): void {
    if (!this.sources.has(clipId)) this.sources.set(clipId, s);
    this.lru = [clipId, ...this.lru.filter((k) => k !== clipId)];
    while (this.lru.length > this.cap) {
      const evict = this.lru.pop()!;
      this.sources.get(evict)?.dispose();
      this.sources.delete(evict);
    }
  }

  /** Iterate live sources (bounded pause sweep on a decode-tier
   * flip — no removal). */
  forEach(fn: (s: T) => void): void {
    for (const s of this.sources.values()) fn(s);
  }

  /** Drop one source (dispose + remove) — rep-mismatch eviction. */
  remove(clipId: string): void {
    const s = this.sources.get(clipId);
    if (!s) return;
    s.dispose();
    this.sources.delete(clipId);
    this.lru = this.lru.filter((k) => k !== clipId);
  }

  disposeAll(): void {
    for (const s of this.sources.values()) s.dispose();
    this.sources.clear(); this.lru = [];
  }

  get size(): number { return this.sources.size; }
}
