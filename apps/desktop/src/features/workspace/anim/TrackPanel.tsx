/** AVEP-4-I1 — tracking inspector.
 *
 * The governed tracking surface bound to the selected clip inside the
 * Professional workspace. A track is a project-scoped atomic-track/v1
 * row on a pinned video source; every mutation rides the governed
 * track.* commands (UCC preview → approval → commit) pinned by
 * expected_track_revision. Tracking JOBS write nothing authoritative:
 * engine output lands on the job row as an atomic-track-proposal/v1
 * and only an explicit 'Apply results' commit — pinned by proposal
 * sha256 + the track's base revision — makes it durable. Manual
 * corrections are user authority and are never overwritten by job
 * output. Evaluations shown here are deterministic authoring
 * evaluations, never rendered output.
 */

import { useEffect, useMemo, useState } from "react";
import {
  apiFetch, listAssetVersions, listTracks, trackEvalAt,
} from "../../../api/client";
import type {
  CommandProposal, TimelineClip, TimelineDetail,
  TrackEvalOut, TrackingObservation, TrackingTrackRow,
} from "../../../api/types";
import { useApp } from "../../../stores/appStore";
import {
  commitTrack, createTrackPayload, deleteTrackPayload,
  duplicateTrackPayload, opTrkCorrect, opTrkCorrectDelete,
  opTrkDisable, opTrkEnable, opTrkMark, opTrkMethod, opTrkName,
  opTrkReset, previewTrack, trackApplyPayload, trackOpsPayload,
  trackRetrackPayload, trackRunPayload,
  type TrackOp,
} from "./trackBridge";
import type { TrackMethod } from "../../../api/types";

const TRACK_METHODS = ["ncc-template", "manual"] as const;
const DIRECTIONS = ["both", "forward", "backward"] as const;
const INTERPS = ["linear", "hold"] as const;

import { DEFAULT_TRACK_METHOD } from "../assistant/trackAssist";

const fmt = (v: number | null | undefined): string =>
  v == null ? "—" : `${Math.round(v * 1000) / 1000}`;

const KIND_BADGE: Record<string, string> = {
  observed: "text-teal", corrected: "text-sky-300",
  interpolated: "text-muted", predicted: "text-muted",
  occluded: "text-amber-200", lost: "text-red-300",
  unavailable: "text-red-300",
};

/** Small labeled numeric field that commits a parsed finite value on
 * blur/Enter — never types a mutation per keystroke. */
function NumField({ label, value, onCommit, disabled, width,
                    step }: {
  label: string; value: number | null | undefined;
  onCommit: (v: number) => void; disabled: boolean;
  width?: string; step?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? (value == null ? "" : String(
    Math.round(value * 1000) / 1000));
  return (
    <label className="text-muted">{label}
      <input value={shown} disabled={disabled}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          if (draft == null) return;
          const v = Number(draft);
          setDraft(null);
          if (Number.isFinite(v)) onCommit(v);
        }}
        onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
        inputMode="decimal" step={step} aria-label={label}
        className={`mt-0.5 block ${width ?? "w-16"} rounded border
          border-line bg-panel px-1 py-0.5 disabled:opacity-40`} />
    </label>
  );
}

function obsGeom(o: TrackingObservation): string {
  if (o.point) return `(${fmt(o.point[0])}, ${fmt(o.point[1])})`;
  if (o.rect)
    return `[${o.rect.map((v) => fmt(v)).join(", ")}]`;
  return "—";
}

export function TrackPanel({ clip, detail, clipLocal,
                              busy, onChanged }: {
  clip: TimelineClip;
  detail: TimelineDetail;
  /** Clip-local frame at the playhead — the track's frames are
   * SOURCE frames (clip.in_frame + clipLocal). */
  clipLocal: number;
  busy: boolean;
  onChanged: () => Promise<unknown> | void;
}) {
  const projectId = useApp((s) => s.currentProjectId) ?? "";
  const jobs = useApp((s) => s.jobs);
  const [tracks, setTracks] = useState<TrackingTrackRow[] | null>(null);
  const [selId, setSelId] = useState<string | null>(null);
  const [srcDims, setSrcDims] = useState<
    { w: number; h: number; frames: number } | null>(null);
  const [live, setLive] = useState<TrackEvalOut | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [issue, setIssue] = useState<string | null>(null);
  const [localBusy, setLocalBusy] = useState(false);
  const [confirmDel, setConfirmDel] =
    useState<CommandProposal | null>(null);
  const [runRequest, setRunRequest] = useState<{
    command: "track.run" | "track.retrack";
    payload: Record<string, unknown>;
    proposal: CommandProposal;
  } | null>(null);
  /** the job id a committed run request returned — progress binds
   * to exactly that job, never to a guessed match. */
  const [lastJobId, setLastJobId] = useState<string | null>(null);
  const [applyProposal, setApplyProposal] =
    useState<CommandProposal | null>(null);
  const [createKind, setCreateKind] = useState<"point" | "rect">("point");
  const [createName, setCreateName] = useState("");
  const [corrDraft, setCorrDraft] = useState<{
    x: string; y: string } | null>(null);
  const [runFrom, setRunFrom] = useState<string>("");
  const [runTo, setRunTo] = useState<string>("");
  const [runDir, setRunDir] =
    useState<"both" | "forward" | "backward">("both");
  const [methodDraft, setMethodDraft] =
    useState<TrackMethod | null>(null);

  /* Tracks bound to this clip, or to the clip's source without a
   * clip binding (asset-scope tracks still describe this source). */
  const clipTracks = useMemo(() => (tracks ?? []).filter(
    (t) => t.clip_id === clip.id ||
      (t.clip_id == null && t.source_asset_id === clip.source_asset_id)),
    [tracks, clip.id, clip.source_asset_id]);
  const track = clipTracks.find((t) => t.id === selId)
    ?? clipTracks[0] ?? null;
  const doc = track?.doc ?? null;
  const method = doc?.method ?? DEFAULT_TRACK_METHOD;
  const dis = busy || localBusy;
  const srcFrames = doc?.source.frames ?? srcDims?.frames
    ?? Math.max(1, clip.out_frame - clip.in_frame);
  /* Source frame under the playhead — tracking docs live in source
   * frame coordinates, so clip-local maps through in_frame. */
  const srcLocal = Math.max(0, clip.in_frame + clipLocal);

  async function refresh() {
    if (!projectId) return;
    try {
      setTracks(await listTracks(projectId));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }
  useEffect(() => { void refresh(); }, [projectId]);

  /* Source dims for the create form — the current version's probe
   * (the same pinned geometry the backend binds). */
  useEffect(() => {
    if (!projectId || doc) return;
    let stale = false;
    listAssetVersions(projectId, clip.source_asset_id)
      .then((vs) => {
        if (stale) return;
        const v = vs.find((x) => x.id === clip.source_version_id)
          ?? vs[vs.length - 1];
        const p = v?.media_json?.probe;
        if (p?.width && p?.height) {
          setSrcDims({ w: Number(p.width), h: Number(p.height),
                       frames: Number(p.frames ?? 0) });
        }
      })
      .catch(() => { if (!stale) setSrcDims(null); });
    return () => { stale = true; };
  }, [projectId, clip.source_asset_id, clip.source_version_id,
      doc?.source?.width]);

  /* Live deterministic evaluation at the playhead — the backend is
   * authoritative; this is authoring evaluation only. */
  useEffect(() => {
    if (!projectId || !track) { setLive(null); return; }
    let stale = false;
    const t = setTimeout(() => {
      trackEvalAt(projectId, track.id, srcLocal)
        .then((r) => { if (!stale) setLive(r); })
        .catch(() => { if (!stale) setLive(null); });
    }, 120);
    return () => { stale = true; clearTimeout(t); };
  }, [projectId, track?.id, track?.revision, srcLocal]);

  async function run(commit: () => Promise<unknown>): Promise<void> {
    setError(null); setIssue(null); setLocalBusy(true);
    try {
      await commit();
      await Promise.all([refresh(), onChanged()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      void refresh();
    } finally { setLocalBusy(false); }
  }

  /** Governed ops pinned by the track's CURRENT revision. */
  const trkOps = (ops: TrackOp[]) => {
    if (!track) return Promise.resolve();
    return run(() => commitTrack(projectId, "track.ops",
      trackOpsPayload({ trackId: track.id, ops,
        expectedTrackRevision: track.revision })));
  };

  /* ── run / retrack requests (job-launching — preview first) ──── */
  const interval = (): { f0: number; f1: number } => {
    const a = Number(runFrom), b = Number(runTo);
    const f0 = Number.isFinite(a) && runFrom !== ""
      ? Math.max(0, Math.trunc(a)) : 0;
    const f1 = Number.isFinite(b) && runTo !== ""
      ? Math.max(f0 + 1, Math.trunc(b)) : srcFrames;
    return { f0, f1: Math.min(srcFrames, Math.max(f0 + 1, f1)) };
  };

  const previewRun = (retrack: boolean) => {
    if (!track) return;
    const { f0, f1 } = interval();
    setError(null); setLocalBusy(true); setRunRequest(null);
    const command = retrack ? "track.retrack" as const
                            : "track.run" as const;
    const payload = retrack
      ? trackRetrackPayload({
          trackId: track.id, fromFrame: f0, toFrame: f1,
          direction: runDir,
          expectedTrackRevision: track.revision })
      : trackRunPayload({
          trackIds: [track.id], fromFrame: f0, toFrame: f1,
          direction: runDir,
          expectedRevisions: { [track.id]: track.revision } });
    void previewTrack(projectId, command, payload)
      .then((proposal) => setRunRequest({ command, payload, proposal }))
      .catch((e) =>
        setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLocalBusy(false));
  };

  const applyRun = () => {
    const req = runRequest;
    if (!req) return;
    void run(async () => {
      const res = await commitTrack(projectId, req.command, req.payload);
      if (res?.job_id) setLastJobId(res.job_id);
    }).then(() => setRunRequest(null));
  };

  /* ── proposal review: the finished job's pending engine rows.
   * Job rows carry no request_json — binding is (a) the job id the
   * commit response returned while this panel is mounted, and (b) a
   * succeeded job whose result_json.proposals names this track. ── */
  const knownJob = lastJobId ? jobs[lastJobId] : undefined;
  const pendingProposal = useMemo(() => {
    for (const j of Object.values(jobs)) {
      if (j.adapter_id !== "ops.track.run"
          || j.status !== "succeeded") continue;
      const pr = (j.result_json?.proposals as
        Record<string, { proposal_sha256?: string;
                         base_revision?: number;
                         interval?: { from_frame: number;
                                      to_frame: number };
                         observations?: TrackingObservation[] } |
        undefined>)?.[track?.id ?? ""];
      if (pr?.proposal_sha256) {
        return { job: j, proposal: pr };
      }
    }
    return null;
  }, [jobs, track?.id]);
  const activeJob = useMemo(() => (knownJob &&
    (knownJob.status === "queued" || knownJob.status === "running")
      ? knownJob : undefined), [knownJob]);

  /* ── observation strip around the playhead ──────────────────── */
  const near = useMemo(() => {
    if (!doc) return [];
    const f = srcLocal;
    return doc.observations
      .filter((o) => Math.abs(o.frame - f) <= 6)
      .sort((a, b) => a.frame - b.frame);
  }, [doc, srcLocal]);
  const liveObs = live?.observation ?? null;
  const corrections = useMemo(() => (doc?.observations ?? [])
    .filter((o) => o.kind === "corrected")
    .sort((a, b) => a.frame - b.frame), [doc]);

  const commitMethod = (patch: Partial<TrackMethod>) => {
    const m = { ...(methodDraft ?? method), ...patch };
    setMethodDraft(m);
    return trkOps([opTrkMethod(m)])
      .then(() => setMethodDraft(null));
  };

  const anchorF = Math.max(0, Math.min(
    Math.trunc(srcLocal), Math.max(0, srcFrames - 1)));

  return (
    <div className="mt-3 rounded border border-line bg-panel p-2"
      data-testid="track-panel">
      <h4 className="text-[11px] font-semibold uppercase tracking-wide
        text-faint">
        Tracking
        <span className="ml-2 normal-case">
          atomic-track/v1 — governed point/region tracking (AVEP-4-I1)
        </span>
      </h4>
      <p className="mt-0.5 text-[10px] text-faint">
        Tracked targets live on the clip's pinned source. Runs queue a
        job and land as a proposal — only 'Apply results' commits
        engine rows; corrections are user authority. Evaluation shown
        is deterministic authoring evaluation, not rendered output.
      </p>

      {/* ── target list ── */}
      <div className="mt-1.5 text-[11px]" data-testid="track-list">
        {clipTracks.length === 0 ? (
          <span className="text-faint">
            no tracked target on this clip's source yet
          </span>
        ) : (
          <div className="flex flex-wrap items-center gap-1.5">
            {clipTracks.map((t) => (
              <button key={t.id}
                onClick={() => setSelId(t.id)}
                title={`${t.kind} · rev ${t.revision} · ` +
                  `${t.doc.observations.length} observations` +
                  (t.clip_id ? "" : " (asset scope)")}
                className={`rounded border px-2 py-0.5
                  ${track?.id === t.id
                    ? "border-teal text-teal"
                    : "border-line text-muted hover:text-fg"}`}
                data-testid={`track-select-${t.id.slice(-6)}`}>
                {t.name || `${t.kind}-${t.id.slice(-6)}`}
                {t.enabled ? "" : " (off)"}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* ── create ── */}
      <div className="mt-1.5 flex flex-wrap items-end gap-2
        text-[11px]" data-testid="track-create-row">
        <label className="text-muted">Kind
          <select value={createKind} disabled={dis}
            onChange={(e) =>
              setCreateKind(e.target.value as "point" | "rect")}
            aria-label="Track kind"
            className="mt-0.5 block w-20 rounded border border-line
              bg-panel px-1 py-0.5">
            <option value="point">point</option>
            <option value="rect">region</option>
          </select>
        </label>
        <label className="text-muted">Name
          <input value={createName} disabled={dis}
            onChange={(e) => setCreateName(e.target.value)}
            placeholder="optional"
            aria-label="Track name"
            className="mt-0.5 block w-28 rounded border border-line
              bg-panel px-1 py-0.5" />
        </label>
        <button disabled={dis || !srcDims}
          onClick={() => void run(() => commitTrack(projectId,
            "track.create", createTrackPayload({
              kind: createKind,
              sourceAssetId: clip.source_asset_id,
              clipId: clip.id,
              timelineId: detail.id,
              anchor: {
                frame: anchorF,
                ...(createKind === "rect" && srcDims
                  ? { rect: [
                      Math.round(srcDims.w * 0.375),
                      Math.round(srcDims.h * 0.375),
                      Math.round(srcDims.w * 0.25),
                      Math.round(srcDims.h * 0.25)] }
                  : { point: srcDims
                      ? [Math.round(srcDims.w / 2),
                         Math.round(srcDims.h / 2)]
                      : [0, 0] }) },
              name: createName || undefined })))}
          title={srcDims
            ? `Create a disabled ${createKind} track anchored at ` +
              `source frame ${anchorF} (recommended default: ` +
              "source center — reposition in the correction row)"
            : "resolving the source probe…"}
          className="rounded bg-action px-2 py-0.5 text-ink
            disabled:opacity-40"
          data-testid="track-create">
          Create track (disabled)
        </button>
        {clipTracks.length > 0 && (
          <span className="text-faint">
            creates a separate target — this clip already has{" "}
            {clipTracks.length}
          </span>
        )}
      </div>

      {track && doc && (
        <>
          {/* ── state row: enable/name/method-kind/duplicate/delete ── */}
          <div className="mt-2 flex flex-wrap items-end gap-2
            text-[11px]">
            <span className="text-muted" data-testid="track-state">
              <span className="text-teal">rev {track.revision}</span>
              {" · "}{track.enabled ? "enabled" : "disabled"}
              {" · "}{doc.kind}
              {" · "}{doc.observations.length} obs
              {" · src "}{doc.source.width}×{doc.source.height}
            </span>
            <button disabled={dis}
              onClick={() => void trkOps([
                track.enabled ? opTrkDisable() : opTrkEnable()])}
              title={track.enabled
                ? "Disable — committed but inert"
                : "Enable — the track's state becomes the authoring " +
                  "truth overlays and downstream eval read"}
              className="rounded border border-line px-2 py-0.5
                text-muted hover:text-fg disabled:opacity-40"
              data-testid="track-enable-toggle">
              {track.enabled ? "Disable" : "Enable"}
            </button>
            <button disabled={dis}
              onClick={() => void run(() => commitTrack(projectId,
                "track.duplicate",
                duplicateTrackPayload(track.id,
                  `${track.name || "track"}-copy`)))}
              title="Duplicate this track — fresh correction identities"
              className="rounded border border-line px-2 py-0.5
                text-muted hover:text-fg disabled:opacity-40">
              Duplicate
            </button>
            <button disabled={dis}
              onClick={async () => {
                setError(null); setLocalBusy(true);
                try {
                  setConfirmDel(await previewTrack(projectId,
                    "track.delete",
                    deleteTrackPayload(track.id, track.revision)));
                } catch (e) {
                  setError(e instanceof Error ? e.message : String(e));
                } finally { setLocalBusy(false); }
              }}
              title="Preview deleting this track"
              className="rounded border border-line px-2 py-0.5
                text-muted hover:text-red-300 disabled:opacity-40">
              Delete…
            </button>
            <button disabled={dis}
              onClick={() => void trkOps([opTrkReset()])}
              title="Clear ALL stored observations (the anchor persists)"
              className="rounded border border-line px-2 py-0.5
                text-muted hover:text-red-300 disabled:opacity-40">
              Reset obs
            </button>
            <label className="text-muted">name
              <input key={track.id + track.revision}
                defaultValue={track.name} disabled={dis}
                onBlur={(e) => {
                  const v = e.target.value;
                  if (v !== track.name)
                    void trkOps([opTrkName(v)]);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.currentTarget.blur();
                }}
                aria-label="Track name"
                className="mt-0.5 block w-24 rounded border border-line
                  bg-panel px-1 py-0.5 disabled:opacity-40" />
            </label>
          </div>

          {confirmDel && (
            <div className="mt-1.5 rounded border border-red-400/40
              bg-card p-2 text-[11px]"
              data-testid="track-delete-proposal">
              <p className="text-red-300">{confirmDel.summary}</p>
              {confirmDel.warnings.map((w, i) => (
                <p key={i} className="mt-0.5 text-amber-200">⚠ {w}</p>))}
              <div className="mt-1 flex gap-2">
                <button disabled={dis}
                  onClick={() => void run(async () => {
                    setConfirmDel(null);
                    await commitTrack(projectId, "track.delete",
                      deleteTrackPayload(track.id, track.revision));
                  })}
                  className="rounded bg-red-500/80 px-2 py-0.5 text-ink
                    disabled:opacity-40">
                  Apply delete
                </button>
                <button onClick={() => setConfirmDel(null)}
                  className="rounded border border-line px-2 py-0.5
                    text-muted">
                  Cancel
                </button>
              </div>
            </div>
          )}

          {/* ── tracking method ── */}
          <div className="mt-2 text-[11px]" data-testid="track-method">
            <span className="text-faint">
              Method — engine configuration; recommended defaults shown
            </span>
            <div className="mt-1 flex flex-wrap items-end gap-2">
              <label className="text-muted">Engine
                <select value={method.name} disabled={dis}
                  onChange={(e) => void commitMethod(
                    { name: e.target.value })}
                  aria-label="Tracking engine"
                  className="mt-0.5 block w-28 rounded border
                    border-line bg-panel px-1 py-0.5">
                  {TRACK_METHODS.map((m) => (
                    <option key={m} value={m}>{m}</option>))}
                </select>
              </label>
              {method.name !== "manual" && (
                <>
                  <NumField label="tpl px" value={method.template_px}
                    disabled={dis} width="w-14"
                    onCommit={(v) => void commitMethod(
                      { template_px: Math.trunc(v) })} />
                  <NumField label="search px"
                    value={method.search_radius_px} disabled={dis}
                    width="w-14"
                    onCommit={(v) => void commitMethod(
                      { search_radius_px: Math.trunc(v) })} />
                  <NumField label="min conf"
                    value={method.min_confidence} disabled={dis}
                    width="w-14" step="0.05"
                    onCommit={(v) => void commitMethod(
                      { min_confidence: v })} />
                  <NumField label="occl conf"
                    value={method.occlude_confidence} disabled={dis}
                    width="w-14" step="0.05"
                    onCommit={(v) => void commitMethod(
                      { occlude_confidence: v })} />
                  <NumField label="ambig Δ"
                    value={method.ambiguity_margin} disabled={dis}
                    width="w-14" step="0.01"
                    onCommit={(v) => void commitMethod(
                      { ambiguity_margin: v })} />
                  <NumField label="reacq f"
                    value={method.reacquire_frames} disabled={dis}
                    width="w-14"
                    onCommit={(v) => void commitMethod(
                      { reacquire_frames: Math.trunc(v) })} />
                </>
              )}
              <label className="text-muted">Interp
                <select value={method.interp} disabled={dis}
                  onChange={(e) => void commitMethod(
                    { interp: e.target.value })}
                  aria-label="Interpolation"
                  className="mt-0.5 block w-20 rounded border
                    border-line bg-panel px-1 py-0.5">
                  {INTERPS.map((i) => (
                    <option key={i} value={i}>{i}</option>))}
                </select>
              </label>
              <label className="flex items-center gap-1 text-muted">
                <input type="checkbox" checked={method.bridge_lost}
                  disabled={dis}
                  onChange={(e) => void commitMethod(
                    { bridge_lost: e.target.checked })}
                  aria-label="Bridge lost spans" />
                bridge lost
              </label>
            </div>
          </div>

          {/* ── run controls ── */}
          <div className="mt-2 text-[11px]" data-testid="track-run">
            <span className="text-faint">
              Run — queues an offline tracking job over a source-frame
              interval containing the anchor (f{doc.anchor?.frame ?? "—"})
            </span>
            <div className="mt-1 flex flex-wrap items-end gap-2">
              <label className="text-muted">from
                <input value={runFrom} disabled={dis}
                  onChange={(e) => setRunFrom(e.target.value)}
                  placeholder="0" inputMode="numeric"
                  aria-label="From source frame"
                  className="mt-0.5 block w-16 rounded border
                    border-line bg-panel px-1 py-0.5" />
              </label>
              <label className="text-muted">to
                <input value={runTo} disabled={dis}
                  onChange={(e) => setRunTo(e.target.value)}
                  placeholder={String(srcFrames)} inputMode="numeric"
                  aria-label="To source frame"
                  className="mt-0.5 block w-16 rounded border
                    border-line bg-panel px-1 py-0.5" />
              </label>
              <label className="text-muted">Direction
                <select value={runDir} disabled={dis}
                  onChange={(e) => setRunDir(
                    e.target.value as typeof runDir)}
                  aria-label="Tracking direction"
                  className="mt-0.5 block w-24 rounded border
                    border-line bg-panel px-1 py-0.5">
                  {DIRECTIONS.map((d) => (
                    <option key={d} value={d}>{d}</option>))}
                </select>
              </label>
              <button disabled={dis || method.name === "manual"}
                onClick={() => previewRun(false)}
                title={method.name === "manual"
                  ? "manual method tracks nothing — corrections only"
                  : "Preview a track.run job over the interval"}
                className="rounded bg-action px-2 py-0.5 text-ink
                  disabled:opacity-40"
                data-testid="track-run-preview">
                Track…
              </button>
              <button disabled={dis || method.name === "manual"}
                onClick={() => previewRun(true)}
                title={"Recompute the interval as a fresh proposal " +
                  "(track.retrack — interval bounded)"}
                className="rounded border border-line px-2 py-0.5
                  text-muted hover:text-fg disabled:opacity-40"
                data-testid="track-retrack-preview">
                Retrack…
              </button>
            </div>
          </div>

          {/* run approval card */}
          {runRequest && (
            <div className="mt-1.5 rounded border border-teal/40
              bg-card p-2 text-[11px]"
              data-testid="track-run-proposal">
              <p className="text-teal">{runRequest.proposal.summary}</p>
              {runRequest.proposal.warnings.map((w, i) => (
                <p key={i} className="mt-0.5 text-amber-200">⚠ {w}</p>))}
              <p className="mt-0.5 text-faint">
                The job writes a proposal only — review and 'Apply
                results' below to commit engine rows.
              </p>
              <div className="mt-1 flex gap-2">
                <button disabled={dis} onClick={applyRun}
                  className="rounded bg-teal/80 px-2 py-0.5 text-ink
                    disabled:opacity-40">
                  Queue job
                </button>
                <button onClick={() => setRunRequest(null)}
                  className="rounded border border-line px-2 py-0.5
                    text-muted">
                  Cancel
                </button>
              </div>
            </div>
          )}

          {/* job progress + cancellation */}
          {activeJob && (
            <div className="mt-1.5 rounded border border-line bg-card
              p-1.5 text-[11px]" data-testid="track-job-progress">
              <span className="text-muted">
                tracking job {activeJob.id.slice(-6)} —{" "}
                {activeJob.status}{" "}
                {Math.round((activeJob.progress ?? 0) * 100)}%
                {activeJob.message ? ` · ${activeJob.message}` : ""}
              </span>
              <div className="mt-1 h-1.5 rounded bg-panel">
                <div className="h-full rounded bg-teal"
                  style={{ width:
                    `${Math.round((activeJob.progress ?? 0) * 100)}%` }} />
              </div>
              <button disabled={dis}
                onClick={() => void apiFetch(
                  `/api/jobs/${activeJob.id}/cancel`,
                  { method: "POST" }).catch((e) => setError(
                    e instanceof Error ? e.message : String(e)))}
                className="mt-1 rounded border border-line px-2 py-0.5
                  text-muted hover:text-red-300 disabled:opacity-40"
                data-testid="track-job-cancel">
                Cancel job
              </button>
            </div>
          )}

          {/* proposal review + governed apply */}
          {pendingProposal && !activeJob && track && (
            <div className="mt-1.5 rounded border border-sky-400/40
              bg-card p-2 text-[11px]" data-testid="track-results">
              <p className="text-sky-300">
                Proposal from job {pendingProposal.job.id.slice(-6)} —{" "}
                {pendingProposal.proposal.observations?.length ?? 0}{" "}
                engine rows over frames{" "}
                {pendingProposal.proposal.interval?.from_frame}–
                {pendingProposal.proposal.interval?.to_frame}
              </p>
              <p className="mt-0.5 font-mono text-faint">
                sha256 {pendingProposal.proposal.proposal_sha256
                  ?.slice(0, 16)}… · base rev{" "}
                {pendingProposal.proposal.base_revision}
              </p>
              <p className="mt-0.5 text-faint">
                Applying replaces only auto rows in the interval —
                manual corrections and out-of-interval rows are never
                touched.
              </p>
              <div className="mt-1 flex gap-2">
                <button disabled={dis}
                  onClick={async () => {
                    setError(null); setLocalBusy(true);
                    try {
                      setApplyProposal(await previewTrack(projectId,
                        "track.results.apply",
                        trackApplyPayload({
                          trackId: track.id,
                          jobId: pendingProposal.job.id,
                          expectedTrackRevision: track.revision,
                          proposalSha256:
                            pendingProposal.proposal
                              .proposal_sha256! })));
                    } catch (e) {
                      setError(e instanceof Error ? e.message
                               : String(e));
                    } finally { setLocalBusy(false); }
                  }}
                  className="rounded bg-action px-2 py-0.5 text-ink
                    disabled:opacity-40"
                  data-testid="track-results-preview">
                  Review apply…
                </button>
              </div>
              {applyProposal && (
                <div className="mt-1.5 rounded border border-teal/40
                  bg-panel p-1.5" data-testid="track-apply-proposal">
                  <p className="text-teal">{applyProposal.summary}</p>
                  {applyProposal.warnings.map((w, i) => (
                    <p key={i} className="mt-0.5 text-amber-200">
                      ⚠ {w}</p>))}
                  <div className="mt-1 flex gap-2">
                    <button disabled={dis}
                      onClick={() => void run(async () => {
                        setApplyProposal(null);
                        await commitTrack(projectId,
                          "track.results.apply",
                          trackApplyPayload({
                            trackId: track.id,
                            jobId: pendingProposal.job.id,
                            expectedTrackRevision: track.revision,
                            proposalSha256: pendingProposal.proposal
                              .proposal_sha256! }));
                      })}
                      className="rounded bg-teal/80 px-2 py-0.5
                        text-ink disabled:opacity-40">
                      Apply results
                    </button>
                    <button onClick={() => setApplyProposal(null)}
                      className="rounded border border-line px-2
                        py-0.5 text-muted">
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ── live evaluation + observations around the playhead ── */}
          <div className="mt-2 rounded border border-line bg-card
            p-1.5 text-[11px]" data-testid="track-eval">
            <span className="text-faint">
              Source frame {anchorF} — deterministic evaluation
            </span>
            {liveObs ? (
              <p className={`font-mono ${KIND_BADGE[liveObs.kind]
                  ?? "text-muted"}`}
                data-testid="track-eval-status">
                {liveObs.kind}
                {" · "}{obsGeom(liveObs)}
                {liveObs.confidence != null
                  ? ` · conf ${fmt(liveObs.confidence)}` : ""}
                {!liveObs.visible ? " · hidden" : ""}
                {liveObs.kind === "unavailable"
                  ? " — no authoritative position" : ""}
              </p>
            ) : (
              <p className="text-faint">
                {track.enabled ? "no evaluation returned"
                               : "disabled — evaluation is inert"}
              </p>
            )}
            {near.length > 0 && (
              <div className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5
                font-mono text-[10px]" data-testid="track-obs-strip">
                {near.map((o) => (
                  <span key={`${o.frame}-${o.correction_id ?? ""}`}
                    title={obsGeom(o)}
                    className={KIND_BADGE[o.kind] ?? "text-muted"}>
                    f{o.frame}:{o.kind.slice(0, 3)}
                    {o.confidence != null
                      ? `·${(o.confidence * 100) | 0}` : ""}
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* ── manual corrections ── */}
          <div className="mt-2 text-[11px]" data-testid="track-correct">
            <span className="text-faint">
              Correction at frame {anchorF} — a corrected row is user
              authority; engine output never overwrites it
            </span>
            <div className="mt-1 flex flex-wrap items-end gap-2">
              <label className="text-muted">x
                <input value={corrDraft?.x ?? ""} disabled={dis}
                  onChange={(e) => setCorrDraft(
                    { ...(corrDraft ?? { y: "" }), x: e.target.value })}
                  placeholder={liveObs?.point
                    ? String(liveObs.point[0]) : "x"}
                  inputMode="decimal" aria-label="Correction x"
                  className="mt-0.5 block w-16 rounded border
                    border-line bg-panel px-1 py-0.5" />
              </label>
              <label className="text-muted">y
                <input value={corrDraft?.y ?? ""} disabled={dis}
                  onChange={(e) => setCorrDraft(
                    { ...(corrDraft ?? { x: "" }), y: e.target.value })}
                  placeholder={liveObs?.point
                    ? String(liveObs.point[1]) : "y"}
                  inputMode="decimal" aria-label="Correction y"
                  className="mt-0.5 block w-16 rounded border
                    border-line bg-panel px-1 py-0.5" />
              </label>
              {doc.kind === "point" ? (
                <button disabled={dis ||
                    !Number.isFinite(Number(corrDraft?.x)) ||
                    !Number.isFinite(Number(corrDraft?.y))}
                  onClick={() => void trkOps([opTrkCorrect({
                    frame: anchorF,
                    point: [Number(corrDraft!.x),
                            Number(corrDraft!.y)] })])
                    .then(() => setCorrDraft(null))}
                  title="Pin a corrected point at this frame (user authority)"
                  className="rounded border border-line px-2 py-0.5
                    text-muted hover:text-teal disabled:opacity-40"
                  data-testid="track-correct-apply">
                  Pin correction
                </button>
              ) : (
                <button disabled={dis || !liveObs?.point}
                  onClick={() => void trkOps([opTrkCorrect({
                    frame: anchorF,
                    rect: liveObs?.rect ??
                      [0, 0, srcDims?.w ?? 1, srcDims?.h ?? 1] })])}
                  title="Pin the current evaluated rect as a correction"
                  className="rounded border border-line px-2 py-0.5
                    text-muted hover:text-teal disabled:opacity-40">
                  Pin current rect
                </button>
              )}
              <button disabled={dis}
                onClick={() => void trkOps([
                  opTrkMark(anchorF, "lost")])}
                title="Mark this frame lost (stops interpolation bridging)"
                className="rounded border border-line px-2 py-0.5
                  text-muted hover:text-red-300 disabled:opacity-40"
                data-testid="track-mark-lost">
                Mark lost
              </button>
              <button disabled={dis}
                onClick={() => void trkOps([
                  opTrkMark(anchorF, "unavailable")])}
                title="Mark this frame unavailable (occluded/hidden)"
                className="rounded border border-line px-2 py-0.5
                  text-muted hover:text-red-300 disabled:opacity-40">
                Mark unavailable
              </button>
            </div>
            {corrections.length > 0 && (
              <div className="mt-1 font-mono text-[10px]"
                data-testid="track-corrections">
                {corrections.slice(-8).map((o) => (
                  <span key={o.correction_id}
                    className="mr-2 text-sky-300">
                    f{o.frame} {obsGeom(o)}
                    <button disabled={dis}
                      onClick={() => void trkOps([
                        opTrkCorrectDelete(o.correction_id!)])}
                      title="Delete this correction"
                      className="ml-0.5 text-muted hover:text-red-300">
                      ✕
                    </button>
                  </span>
                ))}
                {corrections.length > 8 && (
                  <span className="text-faint">
                    +{corrections.length - 8} earlier
                  </span>
                )}
              </div>
            )}
          </div>
        </>
      )}

      {issue && (
        <p className="mt-1.5 text-[11px] text-amber-200"
          data-testid="track-issue">{issue}</p>)}
      {error && (
        <p className="mt-1.5 text-[11px] text-red-300"
          role="alert" data-testid="track-error">{error}</p>)}
    </div>
  );
}
