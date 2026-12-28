/** AVEP-P4 — segment coverage/dedup qualification: coveringSegment is
 * exact (only ready+servable rows at the requested profile count —
 * honest states never substitute), coverageGaps reports the real
 * uncovered windows, inFlight tracks 'generating'. */
import { describe, expect, it } from "vitest";
import type { PreviewSegment } from "../../../api/types";
import {
  coverageGaps, coveringSegment, inFlight, rowsForTimeline,
} from "./previewSegments";

function seg(start: number, end: number, over: Partial<PreviewSegment> = {}):
    PreviewSegment {
  return {
    id: `s${start}`, timeline_id: "t", timeline_revision: 1,
    edl_sha256: "a", start_frame: start, end_frame: end,
    fps_num: 24, fps_den: 1, profile: "p720", fingerprint: "f",
    status: "ready", segment_sha256: "b", byte_size: 10,
    width: 64, height: 48, fps: "24", duration_s: 1, codec: "h264",
    frames: end - start, job_id: "j", error: null,
    file_url: `/x/s${start}`, contract: {},
    created_at: null, updated_at: null, ...over,
  };
}

describe("coveringSegment", () => {
  it("finds the ready row containing the frame", () => {
    const rows = [seg(0, 24), seg(24, 48)];
    expect(coveringSegment(rows, 0)?.start_frame).toBe(0);
    expect(coveringSegment(rows, 23)?.start_frame).toBe(0);
    // half-open: end frame belongs to the next segment
    expect(coveringSegment(rows, 24)?.start_frame).toBe(24);
    expect(coveringSegment(rows, 47)?.start_frame).toBe(24);
  });
  it("returns null outside coverage", () => {
    const rows = [seg(0, 24)];
    expect(coveringSegment(rows, 24)).toBeNull();
    expect(coveringSegment(rows, -1)).toBeNull();
    expect(coveringSegment([], 5)).toBeNull();
  });
  it("non-ready and unservable rows never substitute", () => {
    for (const status of ["generating", "failed", "stale", "missing"]) {
      expect(coveringSegment([seg(0, 24, { status })], 10)).toBeNull();
    }
    expect(coveringSegment([seg(0, 24, { file_url: null })], 10))
      .toBeNull();
  });
  it("profile binds exactly — another profile never substitutes", () => {
    const rows = [seg(0, 24, { profile: "p540" })];
    expect(coveringSegment(rows, 10, "p540")?.profile).toBe("p540");
    expect(coveringSegment(rows, 10, "p720")).toBeNull();
    // unscoped lookup takes any profile
    expect(coveringSegment(rows, 10)).not.toBeNull();
  });
  it("the longest cover wins", () => {
    const rows = [seg(0, 12), seg(0, 48)];
    expect(coveringSegment(rows, 6)?.end_frame).toBe(48);
  });
});

describe("coverageGaps", () => {
  it("reports the uncovered windows for a profile", () => {
    const rows = [seg(0, 24), seg(40, 48)];
    expect(coverageGaps(rows, 0, 48)).toEqual([[24, 40]]);
    expect(coverageGaps(rows, 0, 24)).toEqual([]);
    expect(coverageGaps(rows, 50, 60)).toEqual([[50, 60]]);
  });
  it("non-ready rows and other profiles do not fill gaps", () => {
    const rows = [
      seg(0, 24, { status: "generating" }),
      seg(24, 48, { profile: "p540" }),
    ];
    expect(coverageGaps(rows, 0, 48, "p720")).toEqual([[0, 48]]);
    expect(coverageGaps(rows, 0, 48, "p540")).toEqual([[0, 24]]);
  });
});

describe("rowsForTimeline / inFlight", () => {
  it("sorts rows by start frame", () => {
    expect(rowsForTimeline([seg(24, 48), seg(0, 24)])
      .map((r) => r.start_frame)).toEqual([0, 24]);
  });
  it("only 'generating' is in flight", () => {
    expect(inFlight(seg(0, 24, { status: "generating" }))).toBe(true);
    for (const status of ["ready", "failed", "stale", "missing"]) {
      expect(inFlight(seg(0, 24, { status }))).toBe(false);
    }
  });
});
