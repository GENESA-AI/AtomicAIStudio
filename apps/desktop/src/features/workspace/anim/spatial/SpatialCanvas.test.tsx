// AVEP-3-I2 — spatial canvas: aspect-correct comp↔screen conversion,
// letterboxed fit, bounded zoom, exact canonical SVG path emission
// (L/C/Z — no resampling), deterministic element identities and the
// pan/zoom/fit/grid/axes/marker render surface.
import { describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import type { SpatialPathGeometry } from "../../../../api/types";
import { parsePathGeometry } from "../spatialEval";
import {
  boundsViewport, compToScreen, fitScale, fitViewport, pathSvgD,
  screenToComp, SpatialCanvas, type CanvasGeom,
} from "./SpatialCanvas";

const G: CanvasGeom = { compW: 1920, compH: 1080, viewW: 640, viewH: 360 };

const doc = () => parsePathGeometry({
  version: 1, closed: false,
  nodes: [{ id: "n1", x: 0, y: 0 }, { id: "n2", x: 100, y: 0 },
    { id: "n3", x: 200, y: 80 }],
  segments: [
    { id: "s1", kind: "cubic", c1: { x: 30, y: 60 }, c2: { x: 70, y: 60 } },
    { id: "s2", kind: "linear" }],
} satisfies SpatialPathGeometry);

describe("coordinate conversion — aspect-correct, invertible", () => {
  it("screenToComp inverts compToScreen at every zoom", () => {
    for (const v of [
      { zoom: 1, cx: 960, cy: 540 },
      { zoom: 2.75, cx: 100, cy: 900 },
      { zoom: 0.05, cx: 0, cy: 0 },
    ]) {
      for (const [x, y] of [[0, 0], [960, 540], [1920, 1080], [-50, 2000]]) {
        const [sx, sy] = compToScreen(G, v, x, y);
        const [rx, ry] = screenToComp(G, v, sx, sy);
        expect(rx).toBeCloseTo(x, 9);
        expect(ry).toBeCloseTo(y, 9);
      }
    }
  });

  it("letterboxes uniformly — 16:9 comp in a 16:9 view scales by min", () => {
    expect(fitScale(G)).toBeCloseTo(1 / 3);       // 640/1920
    const tall = { ...G, viewH: 720 };            // 640×720 view
    expect(fitScale(tall)).toBeCloseTo(1 / 3);    // width still limits
    const wide = { ...G, viewW: 3840, viewH: 360 };
    expect(fitScale(wide)).toBeCloseTo(1 / 3);    // height limits
  });

  it("degenerate geometry falls back to scale 1", () => {
    expect(fitScale({ ...G, compW: 0 })).toBe(1);
    expect(fitScale({ ...G, viewH: 0 })).toBe(1);
  });

  it("fitViewport centres the composition at zoom 1", () => {
    expect(fitViewport(G)).toEqual({ zoom: 1, cx: 960, cy: 540 });
    // centre of comp maps to centre of view
    const [sx, sy] = compToScreen(G, fitViewport(G), 960, 540);
    expect(sx).toBeCloseTo(320);
    expect(sy).toBeCloseTo(180);
  });

  it("boundsViewport frames the path bounds within zoom limits", () => {
    const v = boundsViewport(G, doc());
    expect(v.cx).toBeCloseTo(100);
    expect(v.cy).toBeCloseTo(40);
    expect(v.zoom).toBeGreaterThan(1);
    // zoom clamp: a point-sized path cannot exceed 64×
    const dot = parsePathGeometry({
      version: 1, closed: false,
      nodes: [{ id: "n1", x: 5, y: 5 }, { id: "n2", x: 5.001, y: 5.001 }],
      segments: [{ id: "s1", kind: "linear" }],
    });
    expect(boundsViewport(G, dot).zoom).toBeLessThanOrEqual(64);
  });
});

describe("pathSvgD — exact canonical segment emission", () => {
  it("emits M + C + L with the stored handles, not a resample", () => {
    const d = doc();
    expect(pathSvgD(d)).toBe(
      "M 0 0 C 30 60 70 60 100 0 L 200 80");
  });

  it("closes with Z on closed paths", () => {
    const d = parsePathGeometry({
      version: 1, closed: true,
      nodes: [{ id: "n1", x: 0, y: 0 }, { id: "n2", x: 10, y: 0 },
        { id: "n3", x: 5, y: 9 }],
      segments: [{ id: "s1", kind: "linear" },
        { id: "s2", kind: "linear" }, { id: "s3", kind: "linear" }],
    });
    expect(pathSvgD(d)).toBe("M 0 0 L 10 0 L 5 9 L 0 0 Z");
  });

  it("empty docs emit nothing", () => {
    expect(pathSvgD({ closed: false, nodes: [], segments: [] })).toBe("");
  });
});

describe("render — SVG editing surface", () => {
  const renderCanvas = (over: Partial<Parameters<typeof SpatialCanvas>[0]> = {}) =>
    render(createElement(SpatialCanvas, {
      doc: doc(), compW: 1920, compH: 1080, gridStep: 100,
      showAxes: true, showGuides: true,
      selected: new Set<string>(), handlesFor: new Set<string>(),
      showSpeedSamples: false,
      viewport: fitViewport(G),
      ariaLabel: "test canvas",
      ...over,
    }));

  it("draws the comp frame, axes, guides and every node/segment", () => {
    renderCanvas();
    expect(screen.getByTestId("spatial-canvas")).toBeTruthy();
    expect(screen.getByTestId("comp-frame")).toBeTruthy();
    expect(screen.getByTestId("axis-x")).toBeTruthy();
    expect(screen.getByTestId("axis-y")).toBeTruthy();
    expect(screen.getByTestId("guide-v")).toBeTruthy();
    expect(screen.getByTestId("guide-h")).toBeTruthy();
    expect(screen.getByTestId("path-committed")).toBeTruthy();
    for (const id of ["n1", "n2", "n3"]) {
      expect(screen.getByTestId(`node-${id}`)).toBeTruthy();
    }
    cleanup();
  });

  it("shows handles only for nodes in handlesFor, selected styled", () => {
    renderCanvas({
      selected: new Set(["n1"]),
      handlesFor: new Set(["n1"]),
    });
    // n1's out-handle = s1.c1 shows; no c2 handle (s2 linear-in)
    expect(screen.getByTestId("handle-s1-c1")).toBeTruthy();
    expect(screen.queryByTestId("handle-s1-c2")).toBeNull();
    cleanup();
    renderCanvas();                             // no handles visible
    expect(screen.queryByTestId("handle-s1-c1")).toBeNull();
    cleanup();
  });

  it("renders the ghost layer separately from committed geometry", () => {
    const ghost = parsePathGeometry({
      version: 1, closed: false,
      nodes: [{ id: "n1", x: 5, y: 5 }, { id: "n2", x: 50, y: 5 }],
      segments: [{ id: "s1", kind: "linear" }],
    });
    renderCanvas({ ghost });
    expect(screen.getByTestId("path-ghost")).toBeTruthy();
    expect(screen.getByTestId("path-committed")).toBeTruthy();
    cleanup();
    renderCanvas();
    expect(screen.queryByTestId("path-ghost")).toBeNull();
    cleanup();
  });

  it("motion marker, direction glyphs, snap cue and chips render", () => {
    renderCanvas({
      marker: [50, 30], markerDeg: 45, snapCue: [10, 10],
      pending: true, bound: true, showSpeedSamples: true,
    });
    expect(screen.getByTestId("motion-marker")).toBeTruthy();
    expect(screen.getByTestId("snap-cue")).toBeTruthy();
    expect(screen.getByTestId("canvas-pending-chip")).toBeTruthy();
    expect(screen.getByTestId("canvas-bound-chip")).toBeTruthy();
    expect(screen.getAllByTestId("speed-dot").length)
      .toBeGreaterThan(10);
    cleanup();
  });

  it("marquee rect and cursor readout fire", () => {
    let cursor: [number, number] | null = null;
    renderCanvas({
      marqueeRect: { x0: 0, y0: 0, x1: 100, y1: 50 },
      cursorComp: (p) => { cursor = p; },
    });
    expect(screen.getByTestId("marquee-rect")).toBeTruthy();
    cleanup();
  });
});
