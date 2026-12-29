/* P-6 regression — a seek that outlives the fast-path `seeked` bound
 * must still repaint the composite on the late landing; a stale
 * pre-seek draw must never freeze on the canvas (the deterministic
 * "canvas stuck at the pre-seek frame" defect the desktop harness
 * surfaced on cold sources). */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../../api/client", () => ({
  fetchAssetObjectUrl: vi.fn(async () => "blob:asset"),
  fetchProxyObjectUrl: vi.fn(async () => "blob:proxy"),
  fetchSegmentObjectUrl: vi.fn(async () => "blob:seg"),
}));

import {
  SegmentFrameSource, SourcePool, VideoFrameSource,
} from "./frameSource";

interface FakeEl {
  videoWidth: number;
  videoHeight: number;
  currentTime: number;
  paused: boolean;
  plays: number;
  listeners: Record<string, Array<(...a: unknown[]) => void>>;
  rvfc: Array<(n: number, m: { mediaTime?: number }) => void>;
  addEventListener(ev: string, fn: (...a: unknown[]) => void): void;
  removeEventListener(ev: string, fn: (...a: unknown[]) => void): void;
  requestVideoFrameCallback(
    cb: (n: number, m: { mediaTime?: number }) => void): number;
  play(): Promise<void>;
  pause(): void;
  seeked(): void;
  present(mediaTime: number): void;
}

const fakeEl = (): FakeEl => ({
  videoWidth: 640, videoHeight: 360, currentTime: 0,
  paused: true, plays: 0,
  listeners: {}, rvfc: [],
  addEventListener(ev, fn) {
    (this.listeners[ev] ??= []).push(fn);
  },
  removeEventListener(ev, fn) {
    this.listeners[ev]
      = (this.listeners[ev] ?? []).filter((f) => f !== fn);
  },
  requestVideoFrameCallback(cb) { this.rvfc.push(cb); return 1; },
  play() { this.plays++; this.paused = false; return Promise.resolve(); },
  pause() { this.paused = true; },
  seeked() {
    for (const fn of [...(this.listeners.seeked ?? [])]) fn();
  },
  present(mediaTime) {
    for (const cb of this.rvfc.splice(0)) cb(0, { mediaTime });
  },
});

const makeVideo = () => {
  const src = new VideoFrameSource("p1", "asset1", 24, 1);
  const el = fakeEl();
  (src as unknown as { el: unknown }).el = el;
  (src as unknown as { readyP: Promise<void> }).readyP
    = Promise.resolve();
  return { src, el };
};

const makeSeg = () => {
  const src = new SegmentFrameSource("p1", "tl1", "seg1", 200, 24, 1);
  const el = fakeEl();
  (src as unknown as { el: unknown }).el = el;
  (src as unknown as { readyP: Promise<void> }).readyP
    = Promise.resolve();
  return { src, el };
};

describe("late `seeked` landings repaint (P-6)", () => {
  it("VideoFrameSource: a landing after the bound repaints, "
    + "then repaints again on the landing presentation", async () => {
    vi.useFakeTimers();
    try {
      const { src, el } = makeVideo();
      const repaints: string[] = [];
      src.latePresent = () => repaints.push("repaint");
      const p = src.frameAt(60, 60 / 24, 61 / 24, 7, () => true);
      // Fast-path bound + verify bound expire concurrently (~2s):
      // the unverified drawable returns and the late arm stays live.
      await vi.advanceTimersByTimeAsync(2100);
      const res = await p;
      expect(res.ok).toBe(true);
      expect(res.verified).toBe(false);
      expect(res.drawable).toBeTruthy();
      expect(repaints).toHaveLength(0);
      // The element's seek finally lands → the composite repaints.
      el.seeked();
      expect(repaints).toHaveLength(1);
      // The landing presentation itself repaints again (rVFC arm).
      el.present(2.51);
      expect(repaints).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });

  it("VideoFrameSource: a landing superseded by a newer seek "
    + "never repaints through the stale arm", async () => {
    vi.useFakeTimers();
    try {
      const { src, el } = makeVideo();
      const repaints: string[] = [];
      src.latePresent = () => repaints.push("repaint");
      const p1 = src.frameAt(60, 60 / 24, 61 / 24, 7, () => true);
      await vi.advanceTimersByTimeAsync(2100);
      await p1;
      const p2 = src.frameAt(90, 90 / 24, 91 / 24, 7, () => true);
      await vi.advanceTimersByTimeAsync(2100);
      await p2;
      el.seeked();
      // Only the newest seek's arm may repaint — the superseded
      // arm's seq guard blocks it.
      expect(repaints).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it("VideoFrameSource: a stale generation's landing is guarded "
    + "out", async () => {
    vi.useFakeTimers();
    try {
      const { src, el } = makeVideo();
      const repaints: string[] = [];
      src.latePresent = () => repaints.push("repaint");
      let current = 7;
      const isCurrent = (g: number) => g === current;
      const p = src.frameAt(60, 60 / 24, 61 / 24, 7, isCurrent);
      await vi.advanceTimersByTimeAsync(2100);
      await p;
      current = 8;
      const p2 = src.frameAt(90, 90 / 24, 91 / 24, 8, isCurrent);
      await vi.advanceTimersByTimeAsync(2100);
      await p2;
      el.seeked();
      expect(repaints).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it("SegmentFrameSource: identical late-landing repaint "
    + "contract", async () => {
    vi.useFakeTimers();
    try {
      const { src, el } = makeSeg();
      const repaints: string[] = [];
      src.latePresent = () => repaints.push("repaint");
      const p = src.frameAt(260, 7, () => true);
      await vi.advanceTimersByTimeAsync(2100);
      const res = await p;
      expect(res.ok).toBe(true);
      expect(res.verified).toBe(false);
      expect(repaints).toHaveLength(0);
      el.seeked();
      expect(repaints).toHaveLength(1);
      el.present(2.51);
      expect(repaints).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });

  it("fast seeks never arm the late path", async () => {
    vi.useFakeTimers();
    try {
      const { src, el } = makeVideo();
      const repaints: string[] = [];
      src.latePresent = () => repaints.push("repaint");
      const p = src.frameAt(60, 60 / 24, 61 / 24, 7, () => true);
      // `seeked` lands inside the bound, then the verify rVFC.
      await vi.advanceTimersByTimeAsync(0);
      el.seeked();
      await vi.advanceTimersByTimeAsync(0);
      el.present(60.5 / 24);
      await vi.advanceTimersByTimeAsync(10);
      const res = await p;
      expect(res.ok).toBe(true);
      expect(res.verified).toBe(true);
      expect(repaints).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });
});

/* P-6-E2 regression — a paused element can hold the decoded seek
 * frame tens of seconds before the compositor presents it; one
 * muted play cycle forces the pending frame out, then pauses on
 * the first present. */
describe("paused-element presentation kick (E2-D)", () => {
  it("VideoFrameSource: paused element plays once, pauses on first "
    + "present", async () => {
    vi.useFakeTimers();
    try {
      const { src, el } = makeVideo();
      const p = src.frameAt(60, 60 / 24, 61 / 24, 7, () => true);
      await vi.advanceTimersByTimeAsync(0);
      expect(el.plays).toBe(1);          // the kick fired
      el.seeked();
      el.present(60.5 / 24);             // verify + kick-stop rVFCs
      await vi.advanceTimersByTimeAsync(10);
      const res = await p;
      expect(res.ok).toBe(true);
      expect(res.verified).toBe(true);
      expect(el.paused).toBe(true);      // paused on first present
    } finally { vi.useRealTimers(); }
  });

  it("SegmentFrameSource: identical kick contract", async () => {
    vi.useFakeTimers();
    try {
      const { src, el } = makeSeg();
      const p = src.frameAt(260, 7, () => true);
      await vi.advanceTimersByTimeAsync(0);
      expect(el.plays).toBe(1);
      el.seeked();
      el.present(2.51);
      await vi.advanceTimersByTimeAsync(10);
      const res = await p;
      expect(res.ok).toBe(true);
      expect(el.paused).toBe(true);
    } finally { vi.useRealTimers(); }
  });
});

/* P-6-E2 regression — bounded decode prewarm: warm() positions a
 * source near its upcoming target (no verification) and repeats
 * only for a materially different target; the pool accepts
 * caller-built sources inside the same cap. */
describe("bounded prewarm (E2-D)", () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it("VideoFrameSource.warm positions once per material target",
    async () => {
      const { src, el } = makeVideo();
      src.warm(2.0);
      await flush(); await flush(); await flush();
      expect(el.currentTime).toBe(2.0);
      el.currentTime = 9;                // someone else positioned it
      src.warm(2.0);                     // same target — no re-seek
      await flush(); await flush();
      expect(el.currentTime).toBe(9);
      src.warm(3.0);                     // material change — re-warm
      await flush(); await flush();
      expect(el.currentTime).toBe(3.0);
    });

  it("SegmentFrameSource.warm positions at the segment start",
    async () => {
      const { src, el } = makeSeg();
      src.warm();
      await flush(); await flush(); await flush();
      expect(el.currentTime).toBeCloseTo(0.5 / 24, 9);
      el.currentTime = 3;
      src.warm();                        // once per segment
      await flush(); await flush();
      expect(el.currentTime).toBe(3);
    });

  it("SourcePool.put inserts a caller-built source inside the cap",
    () => {
      const disposed: string[] = [];
      const mk = (id: string) =>
        ({ dispose: () => disposed.push(id) });
      const pool = new SourcePool(2, mk);
      pool.get("a"); pool.get("b");
      const s = mk("c");
      pool.put("c", s);
      expect(pool.peek("c")).toBe(s);
      expect(pool.size).toBe(2);         // cap evicted the LRU 'a'
      expect(pool.peek("a")).toBeUndefined();
      expect(disposed).toEqual(["a"]);
    });
});
