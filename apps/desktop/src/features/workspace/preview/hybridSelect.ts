/** P-5 — the hybrid-preview deterministic source selection
 * (`atomic-hybrid-preview/v1` presentation mirror).
 *
 * This module mirrors the CANONICAL Python rule
 * (`app/domain/hybrid_preview.py#select`) verbatim — the coverage
 * map arrives classified from the backend and the same pure rule
 * resolves the per-frame source synchronously for the transport.
 * The cross-language fixture tests assert identical decisions on
 * identical inputs; any rule change must land in both.
 *
 * Stability (Package B): identical inputs → identical decisions
 * (fixed priority, no ties). Oscillation during continuous playback
 * is bounded by the finite documented latch — a decided source is
 * held for its coverage interval while it remains serviceable and
 * re-evaluated at every interval boundary, seek or ineligibility;
 * it is never sticky past correctness.
 */
import type { CoverageInterval, HybridMode } from "../../../api/types";

export const HYBRID_CONTRACT = "atomic-hybrid-preview/v1";

export type HybridSource =
  "original" | "proxy" | "rendered" | "unavailable";

export interface SourceDecision {
  source: HybridSource;
  reason: string;
}

/** The interval containing global frame n — intervals are maximal
 * uniform half-open runs; an uncovered n (beyond the program end or
 * in a bounds hole) returns null. */
export function intervalAt(
  ivs: CoverageInterval[], n: number,
): CoverageInterval | null {
  for (const iv of ivs) {
    if (n >= iv.start && n < iv.end) return iv;
  }
  return null;
}

/** The canonical rule — mirrors hybrid_preview.select() exactly. */
export function selectSource(
  mode: HybridMode, iv: CoverageInterval,
): SourceDecision {
  if (iv.requires_rendered) {
    if (iv.rendered === "ready") {
      return { source: "rendered",
        reason: "committed cinematic content requires the rendered "
          + "preview — verified segment serving" };
    }
    return { source: "unavailable",
      reason: "interval requires the rendered preview ("
        + iv.reasons.join("; ") + `) — segment ${iv.rendered}` };
  }
  if (mode === "auto") {
    if (iv.rendered === "ready") {
      return { source: "rendered",
        reason: "verified rendered coverage at this quality — "
          + "engine-qualified composite" };
    }
    if (iv.proxy === "ready") {
      return { source: "proxy",
        reason: "verified proxy coverage at this quality — "
          + "decode-efficient faithful stand-in" };
    }
    return { source: "original",
      reason: "faithful interactive composite on original media" };
  }
  if (mode === "original") {
    return { source: "original",
      reason: "original preference — faithful composite" };
  }
  if (mode === "proxy") {
    if (iv.proxy === "ready") {
      return { source: "proxy",
        reason: "proxy preference — verified proxy coverage at "
          + "this quality" };
    }
    return { source: "original",
      reason: `proxy preference — proxy coverage ${iv.proxy} at `
        + "this quality; faithful original fallback" };
  }
  /* mode === "rendered" */
  if (iv.rendered === "ready") {
    return { source: "rendered",
      reason: "rendered preference — verified segment coverage" };
  }
  return { source: "original",
    reason: `rendered preference — coverage ${iv.rendered}; `
      + "faithful original fallback while the segment is missing" };
}

/** Decide the source for global frame n under a mode. Coverage that
 * hasn't been fetched yet (null) or has no interval for n yields the
 * honest unavailable decision — never a guessed substitution. */
export function decisionFor(
  mode: HybridMode, ivs: CoverageInterval[] | null, n: number,
): SourceDecision {
  if (!ivs) {
    return { source: "unavailable",
      reason: "hybrid coverage not yet loaded" };
  }
  const iv = intervalAt(ivs, n);
  if (!iv) {
    return { source: "unavailable",
      reason: `frame ${n} is outside the visual program` };
  }
  return selectSource(mode, iv);
}

/** Does a latched source remain serviceable on this interval? The
 * latch never survives correctness — a source that lost its
 * eligibility or availability is dropped at once. */
function serviceable(source: HybridSource, iv: CoverageInterval): boolean {
  switch (source) {
    case "rendered": return iv.rendered === "ready";
    case "proxy": return !iv.requires_rendered && iv.proxy === "ready";
    case "original": return !iv.requires_rendered;
    case "unavailable": return true;
  }
}

/** Faithfulness rank — a strictly-better verified source may
 * upgrade a held decision mid-interval (one-way hop, never a
 * re-hop); a held lower rank is never displaced sideways. */
const RANK: Record<HybridSource, number> =
  { unavailable: 0, original: 1, proxy: 2, rendered: 3 };

/** Finite documented stabilization latch (Package B): during
 * continuous playback the decided source for an interval is held
 * while it stays serviceable — BUT (a) it releases the instant the
 * latched source loses serviceability, (b) it upgrades immediately
 * to a strictly higher-rank fresh decision (verified coverage that
 * just arrived must not wait for the boundary — one upward hop per
 * arrival, not oscillation), and (c) every interval boundary,
 * seek or paused request re-evaluates fresh. Coverage/row refreshes
 * deliberately do NOT reset it — that's what bounds mid-interval
 * source churn during continuous playback. */
export class SourceLatch {
  private key: string | null = null;
  private decision: SourceDecision | null = null;

  resolve(ivs: CoverageInterval[] | null, n: number,
          mode: HybridMode): SourceDecision {
    const iv = intervalAt(ivs ?? [], n);
    const key = iv ? `${iv.start}-${iv.end}` : `x${n}`;
    if (this.key === key && iv && this.decision
        && serviceable(this.decision.source, iv)) {
      const fresh = selectSource(mode, iv);
      if (RANK[fresh.source] <= RANK[this.decision.source]) {
        return this.decision;
      }
      this.decision = fresh;
      return fresh;
    }
    const d = decisionFor(mode, ivs, n);
    this.key = key;
    this.decision = d;
    return d;
  }

  reset(): void { this.key = null; this.decision = null; }
}

/** One concise human explanation for the coverage strip + assistant
 * 'explain' intents — names the selected source and WHY. */
export function explainInterval(
  mode: HybridMode, ivs: CoverageInterval[] | null, n: number,
): string {
  const d = decisionFor(mode, ivs, n);
  const iv = ivs ? intervalAt(ivs, n) : null;
  const span = iv ? `frames ${iv.start}–${iv.end}` : `frame ${n}`;
  return `${span}: ${d.source} — ${d.reason}`;
}
