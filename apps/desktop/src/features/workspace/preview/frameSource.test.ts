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

import { SegmentFrameSource, VideoFrameSource } from "./frameSource";

interface FakeEl {
  videoWidth: number;
  videoHeight: number;
  currentTime: number;
  listeners: Record<string, Array<(...a: unknown[]) => void>>;
  rvfc: Array<(n: number, m: { mediaTime?: number }) => void>;
  addEventListener(ev: string, fn: (...a: unknown[]) => void): void;
  removeEventListener(ev: string, fn: (...a: unknown[]) => void): void;
  requestVideoFrameCallback(
    cb: (n: number, m: { mediaTime?: number }) => void): number;
  seeked(): void;
  present(mediaTime: number): void;
}

const fakeEl = (): FakeEl => ({
  videoWidth: 640, videoHeight: 360, currentTime: 0,
  listeners: {}, rvfc: [],
  addEventListener(ev, fn) {
    (this.listeners[ev] ??= []).push(fn);
  },
  removeEventListener(ev, fn) {
    this.listeners[ev]
      = (this.listeners[ev] ?? []).filter((f) => f !== fn);
  },
  requestVideoFrameCallback(cb) { this.rvfc.push(cb); return 1; },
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
