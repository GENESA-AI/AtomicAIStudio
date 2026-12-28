/** AVEP-3-I4 — camera-follow inspector.
 *
 * The governed follow surface bound 1:1 to the selected camera inside
 * CameraPanel. A follow is a project-scoped camerafollow/v1 row; every
 * mutation rides camerafollow.ops (or create/delete through the UCC
 * preview → approval → commit path) pinned by expected_follow_revision.
 * An enabled follow on an enabled camera is honest refusal state for
 * preview/export until AVEP-3-I5 qualifies follow rendering — the
 * live evaluation shown here is deterministic authoring evaluation,
 * never rendered output.
 */

import { useEffect, useMemo, useState } from "react";
import {
  followEvalAt, listCameraFollows, listSpatialPaths,
} from "../../../api/client";
import type {
  CameraFollowRow, CameraRow, CommandProposal, FollowEvalOut,
  SpatialPathRow, TimelineDetail,
} from "../../../api/types";
import { useApp } from "../../../stores/appStore";
import {
  commitFollow, createFollowPayload, deleteFollowPayload,
  followOpsPayload, previewFollow,
  type FollowOp,
} from "./followBridge";
import { parsePathGeometry, type SpatialPathDoc } from "./spatialEval";
import { FollowViewport } from "./camera/FollowViewport";

const FOLLOW_MODES = [
  "locked", "smooth", "lead", "lag", "dead_zone", "custom",
] as const;
const TARGET_ANCHORS = [
  "center", "top", "bottom", "left", "right",
] as const;
const AXES = ["both", "x", "y"] as const;
const FALLBACKS = ["hold", "refuse"] as const;

/** Framing-anchor presets — normalized (u, v) in [0, 1]. */
const ANCHOR_PRESETS: [string, number, number][] = [
  ["center", 0.5, 0.5], ["top-left", 0, 0], ["top", 0.5, 0],
  ["top-right", 1, 0], ["left", 0, 0.5], ["right", 1, 0.5],
  ["bot-left", 0, 1], ["bottom", 0.5, 1], ["bot-right", 1, 1],
  ["third-TL", 1 / 3, 1 / 3], ["third-TR", 2 / 3, 1 / 3],
  ["third-BL", 1 / 3, 2 / 3], ["third-BR", 2 / 3, 2 / 3],
];

const fmt = (v: number | null | undefined): string =>
  v == null ? "—" : `${Math.round(v * 1000) / 1000}`;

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

export function FollowPanel({ cam, detail, tlFrame,
                              busy, onChanged }: {
  cam: CameraRow;
  detail: TimelineDetail;
  /** Absolute timeline frame for live evaluation. */
  tlFrame: number;
  busy: boolean;
  onChanged: () => Promise<unknown> | void;
}) {
  const projectId = useApp((s) => s.currentProjectId) ?? "";
  const compW = useApp((s) => s.currentProject()?.width) || 1920;
  const compH = useApp((s) => s.currentProject()?.height) || 1080;
  const [follows, setFollows] = useState<CameraFollowRow[] | null>(null);
  const [paths, setPaths] = useState<SpatialPathRow[] | null>(null);
  const [confirmDel, setConfirmDel] =
    useState<CommandProposal | null>(null);
  const [live, setLive] = useState<FollowEvalOut | null>(null);
  const [issue, setIssue] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [localBusy, setLocalBusy] = useState(false);
  const [addTargetId, setAddTargetId] = useState("");
  const [pathSel, setPathSel] = useState("");

  const follow = follows?.find((f) => f.camera_id === cam.id) ?? null;
  const spec = follow?.spec ?? null;
  const dis = busy || localBusy;

  async function refresh() {
    if (!projectId) return;
    try {
      const [fs, ps] = await Promise.all(
        [listCameraFollows(projectId), listSpatialPaths(projectId)]);
      setFollows(fs); setPaths(ps);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }
  useEffect(() => { void refresh(); }, [projectId]);

  /* Live deterministic evaluation at the playhead — the backend is
   * authoritative; this is authoring evaluation only. Disabled or
   * absent follows still return the resolved follow document. */
  useEffect(() => {
    if (!projectId || !follow) { setLive(null); return; }
    let stale = false;
    const t = setTimeout(() => {
      followEvalAt(projectId, detail.id, tlFrame)
        .then((r) => { if (!stale) setLive(r); })
        .catch(() => { if (!stale) setLive(null); });
    }, 120);
    return () => { stale = true; clearTimeout(t); };
  }, [projectId, detail.id, follow?.id, follow?.revision,
      follow?.enabled, tlFrame]);

  async function run(commit: () => Promise<unknown>): Promise<void> {
    setError(null); setLocalBusy(true);
    try {
      await commit();
      await Promise.all([refresh(), onChanged()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      void refresh();   // re-sync the pinned revision after a refusal
    } finally { setLocalBusy(false); }
  }

  /** Governed ops pinned by the follow's CURRENT revision. */
  const folOps = (ops: FollowOp[]) => {
    if (!follow) return Promise.resolve();
    return run(() => commitFollow(projectId, "camerafollow.ops",
      followOpsPayload({ followId: follow.id, ops,
        expectedFollowRevision: follow.revision })));
  };

  /* Eligible target clips — clips on this timeline on non-audio
   * tracks. Availability (visible track, frame range) resolves at
   * eval time; the add check is same-project membership. */
  const audioTracks = new Set(
    (detail.tracks ?? []).filter((t) => t.kind === "audio")
      .map((t) => t.id));
  const targetable = (detail.clips ?? []).filter(
    (c) => !audioTracks.has(c.track_id ?? ""));
  const clipName = (id: string): string => {
    const c = (detail.clips ?? []).find((x) => x.id === id);
    return c ? `${c.id.slice(-6)} @${c.start_frames}` : id;
  };

  const ev = live?.evaluated ?? null;

  /* Parsed path docs — the follow's constraint path + the camera's
   * authored motion path (for the overlay's center marker). */
  const followPathDoc: SpatialPathDoc | null = useMemo(() => {
    const pid = spec?.path.path_id;
    const row = pid ? paths?.find((p) => p.id === pid) : null;
    if (!row) return null;
    try { return parsePathGeometry(row.geometry); }
    catch { return null; }
  }, [spec, paths]);
  const camPathDoc: SpatialPathDoc | null = useMemo(() => {
    const pid = cam.spec?.path?.path_id;
    const row = pid ? paths?.find((p) => p.id === pid) : null;
    if (!row) return null;
    try { return parsePathGeometry(row.geometry); }
    catch { return null; }
  }, [cam.spec, paths]);

  return (
    <div className="mt-3 rounded border border-line bg-panel p-2"
      data-testid="follow-panel">
      <h4 className="text-[11px] font-semibold uppercase tracking-wide
        text-faint">
        Camera follow
        <span className="ml-2 normal-case">
          camerafollow/v1 — deterministic target pursuit (AVEP-3-I4)
        </span>
      </h4>
      <p className="mt-0.5 text-[10px] text-faint">
        The camera pursues resolved clip targets in composition space.
        An enabled follow on an enabled camera refuses preview/export
        until AVEP-3-I5 qualifies follow rendering; evaluation here is
        deterministic authoring evaluation, not rendered output.
      </p>

      {!follow ? (
        <div className="mt-1.5 flex items-center gap-2 text-[11px]">
          <button disabled={dis}
            onClick={() => void run(() => commitFollow(projectId,
              "camerafollow.create",
              createFollowPayload({ cameraId: cam.id })))}
            title="Create a disabled camerafollow/v1 row bound to this camera"
            className="rounded bg-action px-2 py-0.5 text-ink
              disabled:opacity-40"
            data-testid="follow-create">
            Create follow (disabled)
          </button>
          <span className="text-faint">
            one follow per camera — created disabled by convention
          </span>
        </div>
      ) : spec && (
        <>
          {/* ── state row: enable / mode / axes / fallback / delete ── */}
          <div className="mt-1.5 flex flex-wrap items-end gap-2
            text-[11px]">
            <span className="text-muted"
              data-testid="follow-state">
              <span className="text-teal">rev {follow.revision}</span>
              {" · "}{follow.enabled ? "enabled" : "disabled"}
              {" · "}{spec.mode}
            </span>
            <button disabled={dis}
              onClick={() => void folOps([
                { op: "fol.enable", enabled: !follow.enabled }])}
              title={follow.enabled
                ? "Disable — committed but inert"
                : "Enable — with an enabled camera, preview/export " +
                  "refuse (I5 scope)"}
              className="rounded border border-line px-2 py-0.5
                text-muted hover:text-fg disabled:opacity-40"
              data-testid="follow-enable-toggle">
              {follow.enabled ? "Disable" : "Enable"}
            </button>
            <label className="text-muted">Mode
              <select value={spec.mode} disabled={dis}
                onChange={(e) => void folOps([
                  { op: "fol.mode", mode: e.target.value }])}
                aria-label="Follow mode"
                className="mt-0.5 block w-24 rounded border border-line
                  bg-panel px-1 py-0.5">
                {FOLLOW_MODES.map((m) => (
                  <option key={m} value={m}>{m.replace("_", "-")}</option>))}
              </select>
            </label>
            <label className="text-muted">Axes
              <select value={spec.axes} disabled={dis}
                onChange={(e) => void folOps([
                  { op: "fol.axes",
                    axes: e.target.value as "both" | "x" | "y" }])}
                aria-label="Follow axes"
                className="mt-0.5 block w-16 rounded border border-line
                  bg-panel px-1 py-0.5">
                {AXES.map((a) => (
                  <option key={a} value={a}>{a}</option>))}
              </select>
            </label>
            <label className="text-muted">Fallback
              <select value={spec.fallback} disabled={dis}
                onChange={(e) => void folOps([
                  { op: "fol.fallback",
                    fallback: e.target.value as "hold" | "refuse" }])}
                aria-label="Target-loss fallback"
                title="hold — keep the last resolved target; refuse — honest unavailable"
                className="mt-0.5 block w-20 rounded border border-line
                  bg-panel px-1 py-0.5">
                {FALLBACKS.map((f) => (
                  <option key={f} value={f}>{f}</option>))}
              </select>
            </label>
            <button disabled={dis}
              onClick={() => void folOps([{ op: "fol.reset" }])}
              title="Reset all spec fields to contract defaults (keeps targets)"
              className="rounded border border-line px-2 py-0.5
                text-muted hover:text-red-300 disabled:opacity-40">
              Reset spec
            </button>
            <button disabled={dis}
              onClick={async () => {
                setError(null); setLocalBusy(true);
                try {
                  setConfirmDel(await previewFollow(projectId,
                    "camerafollow.delete",
                    deleteFollowPayload(follow.id, follow.revision)));
                } catch (e) {
                  setError(e instanceof Error ? e.message : String(e));
                } finally { setLocalBusy(false); }
              }}
              title="Preview deleting this follow"
              className="rounded border border-line px-2 py-0.5
                text-muted hover:text-red-300 disabled:opacity-40">
              Delete…
            </button>
          </div>

          {confirmDel && (
            <div className="mt-1.5 rounded border border-red-400/40
              bg-card p-2 text-[11px]"
              data-testid="follow-delete-proposal">
              <p className="text-red-300">{confirmDel.summary}</p>
              {confirmDel.warnings.map((w, i) => (
                <p key={i} className="mt-0.5 text-amber-200">⚠ {w}</p>))}
              <div className="mt-1 flex gap-2">
                <button disabled={dis}
                  onClick={() => void run(async () => {
                    setConfirmDel(null);
                    await commitFollow(projectId, "camerafollow.delete",
                      deleteFollowPayload(follow.id, follow.revision));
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

          {/* ── targets ── */}
          <div className="mt-2 text-[11px]" data-testid="follow-targets">
            <span className="text-faint">
              Targets — resolved clip anchor points, weighted
              ({spec.targets.length} of {64 /* FOLLOW_MAX_TARGETS */} max)
            </span>
            {spec.targets.map((t) => (
              <div key={t.clip_id}
                className="mt-1 flex flex-wrap items-center gap-1.5">
                <span className="font-mono text-muted"
                  title={t.clip_id}>
                  {clipName(t.clip_id)}
                </span>
                <NumField label="w" value={t.weight} disabled={dis}
                  width="w-14"
                  onCommit={(v) => void folOps([
                    { op: "fol.target.weight",
                      clip_id: t.clip_id, weight: v }])} />
                <label className="text-muted">anchor
                  <select value={t.anchor} disabled={dis}
                    onChange={(e) => void folOps([
                      { op: "fol.target.anchor", clip_id: t.clip_id,
                        anchor: e.target.value }])}
                    aria-label={`anchor for ${t.clip_id}`}
                    className="mt-0.5 block w-20 rounded border
                      border-line bg-panel px-1 py-0.5">
                    {TARGET_ANCHORS.map((a) => (
                      <option key={a} value={a}>{a}</option>))}
                  </select>
                </label>
                <button disabled={dis}
                  onClick={() => void folOps([
                    { op: "fol.target.remove", clip_id: t.clip_id }])}
                  title="Remove this target"
                  className="rounded border border-line px-1.5 py-0.5
                    text-muted hover:text-red-300 disabled:opacity-40">
                  ✕
                </button>
              </div>
            ))}
            <div className="mt-1 flex items-center gap-1.5">
              <select value={addTargetId} disabled={dis}
                onChange={(e) => setAddTargetId(e.target.value)}
                aria-label="Add target clip"
                className="w-44 rounded border border-line bg-panel
                  px-1 py-0.5">
                <option value="">— add a clip target —</option>
                {targetable
                  .filter((c) => !spec.targets.some(
                    (t) => t.clip_id === c.id))
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {clipName(c.id)}
                    </option>))}
              </select>
              <button disabled={dis || !addTargetId}
                onClick={() => void folOps([
                  { op: "fol.target.add", clip_id: addTargetId }])
                    .then(() => setAddTargetId(""))}
                className="rounded border border-line px-2 py-0.5
                  text-muted hover:text-teal disabled:opacity-40"
                data-testid="follow-target-add">
                Add
              </button>
            </div>
          </div>

          {/* ── framing anchor + offset ── */}
          <div className="mt-2 flex flex-wrap items-end gap-2
            text-[11px]" data-testid="follow-framing">
            <span className="w-full text-faint">
              Framing anchor — where in the frame the target sits
              (u {fmt(spec.anchor.u)}, v {fmt(spec.anchor.v)}) + offset
            </span>
            {ANCHOR_PRESETS.map(([label, u, v]) => (
              <button key={label} disabled={dis}
                onClick={() => void folOps([{ op: "fol.anchor", u, v }])}
                title={`Frame the target at (${u.toFixed(2)}, ${v.toFixed(2)})`}
                className={`rounded border px-1.5 py-0.5
                  disabled:opacity-40 ${Math.abs(spec.anchor.u - u) < 1e-9
                    && Math.abs(spec.anchor.v - v) < 1e-9
                  ? "border-teal text-teal"
                  : "border-line text-muted hover:text-fg"}`}>
                {label}
              </button>
            ))}
            <NumField label="off x" value={spec.offset.x}
              disabled={dis}
              onCommit={(v) => void folOps([
                { op: "fol.offset", x: v, y: spec.offset.y }])} />
            <NumField label="off y" value={spec.offset.y}
              disabled={dis}
              onCommit={(v) => void folOps([
                { op: "fol.offset", x: spec.offset.x, y: v }])} />
          </div>

          {/* ── pursuit tuning ── */}
          <div className="mt-2 flex flex-wrap items-end gap-3
            text-[11px]" data-testid="follow-tuning">
            <NumField label="tau s" value={spec.smoothing.tau_seconds}
              disabled={dis} step="0.05"
              onCommit={(v) => void folOps([
                { op: "fol.smooth", tau_seconds: v }])} />
            <NumField label="lead f" value={spec.temporal.lead_frames}
              disabled={dis}
              onCommit={(v) => void folOps([
                { op: "fol.temporal", lead_frames: v,
                  lag_frames: 0 }])} />
            <NumField label="lag f" value={spec.temporal.lag_frames}
              disabled={dis}
              onCommit={(v) => void folOps([
                { op: "fol.temporal", lead_frames: 0,
                  lag_frames: v }])} />
            <NumField label="dz w" value={spec.dead_zone.w}
              disabled={dis} step="0.05"
              onCommit={(v) => void folOps([
                { op: "fol.deadzone", w: v, h: spec.dead_zone.h }])} />
            <NumField label="dz h" value={spec.dead_zone.h}
              disabled={dis} step="0.05"
              onCommit={(v) => void folOps([
                { op: "fol.deadzone", w: spec.dead_zone.w, h: v }])} />
          </div>

          {/* ── adaptive zoom ── */}
          <div className="mt-2 flex flex-wrap items-end gap-3
            text-[11px]" data-testid="follow-zoom">
            <label className="flex items-center gap-1 text-muted">
              <input type="checkbox"
                checked={spec.framing.adaptive_zoom} disabled={dis}
                onChange={(e) => void folOps([
                  { op: "fol.framing",
                    adaptive_zoom: e.target.checked }])}
                aria-label="Adaptive zoom" />
              adaptive zoom
            </label>
            <NumField label="margin" value={spec.framing.margin}
              disabled={dis || !spec.framing.adaptive_zoom} step="0.05"
              onCommit={(v) => void folOps([
                { op: "fol.framing", margin: v }])} />
            <NumField label="min z" value={spec.framing.min_zoom}
              disabled={dis || !spec.framing.adaptive_zoom}
              onCommit={(v) => void folOps([
                { op: "fol.framing", min_zoom: v }])} />
            <NumField label="max z" value={spec.framing.max_zoom}
              disabled={dis || !spec.framing.adaptive_zoom}
              onCommit={(v) => void folOps([
                { op: "fol.framing", max_zoom: v }])} />
            <NumField label="zoom τ"
              value={spec.framing.zoom_tau_seconds}
              disabled={dis || !spec.framing.adaptive_zoom} step="0.05"
              onCommit={(v) => void folOps([
                { op: "fol.framing", zoom_tau_seconds: v }])} />
          </div>

          {/* ── path constraint ── */}
          <div className="mt-2 flex flex-wrap items-end gap-2
            text-[11px]" data-testid="follow-path">
            <span className="w-full text-faint">
              Path constraint — the pursuit point projected onto a
              spatialpath/v1 trajectory
            </span>
            {!spec.path.path_id ? (
              <>
                <label className="text-muted">Path
                  <select value={pathSel} disabled={dis}
                    onChange={(e) => setPathSel(e.target.value)}
                    aria-label="Follow constraint path"
                    className="mt-0.5 block w-44 rounded border
                      border-line bg-panel px-1 py-0.5">
                    <option value="">— choose a path —</option>
                    {(paths ?? []).map((p) => (
                      <option key={p.id} value={p.id}>{p.name}</option>))}
                  </select>
                </label>
                <button disabled={dis || !pathSel}
                  onClick={() => void folOps([
                    { op: "fol.path", path_id: pathSel,
                      mode: "project" }])}
                  title="Constrain the pursuit to this path (projected)"
                  className="rounded border border-line px-2 py-0.5
                    text-muted hover:text-fg disabled:opacity-40">
                  Constrain
                </button>
              </>
            ) : (
              <>
                <span className="text-muted"
                  data-testid="follow-path-state">
                  Constrained to <span className="text-teal">
                    {paths?.find((p) => p.id === spec.path.path_id)
                      ?.name ?? spec.path.path_id}</span>
                  {" · "}{spec.path.mode}
                </span>
                <label className="text-muted">Mode
                  <select value={spec.path.mode} disabled={dis}
                    onChange={(e) => void folOps([
                      { op: "fol.path",
                        mode: e.target.value as "project" | "offset",
                        offset_x: spec.path.offset_x,
                        offset_y: spec.path.offset_y }])}
                    aria-label="Path constraint mode"
                    className="mt-0.5 block w-20 rounded border
                      border-line bg-panel px-1 py-0.5">
                    <option value="project">project</option>
                    <option value="offset">offset</option>
                  </select>
                </label>
                {spec.path.mode === "offset" && (
                  <>
                    <NumField label="path off x"
                      value={spec.path.offset_x} disabled={dis}
                      onCommit={(v) => void folOps([
                        { op: "fol.path", mode: "offset",
                          offset_x: v,
                          offset_y: spec.path.offset_y }])} />
                    <NumField label="path off y"
                      value={spec.path.offset_y} disabled={dis}
                      onCommit={(v) => void folOps([
                        { op: "fol.path", mode: "offset",
                          offset_x: spec.path.offset_x,
                          offset_y: v }])} />
                  </>
                )}
                <button disabled={dis}
                  onClick={() => void folOps([
                    { op: "fol.path", path_id: null }])}
                  title="Remove the path constraint — the path stays in the library"
                  className="rounded border border-line px-2 py-0.5
                    text-muted hover:text-red-300 disabled:opacity-40">
                  Unbind
                </button>
              </>
            )}
          </div>

          {/* ── override ── */}
          <div className="mt-2 flex flex-wrap items-end gap-3
            text-[11px]" data-testid="follow-override">
            <label className="flex items-center gap-1 text-muted">
              <input type="checkbox" checked={spec.override.enabled}
                disabled={dis}
                onChange={(e) => void folOps([
                  { op: "fol.override",
                    enabled: e.target.checked }])}
                aria-label="Follow override" />
              override
            </label>
            <NumField label="dx" value={spec.override.dx}
              disabled={dis || !spec.override.enabled}
              onCommit={(v) => void folOps([
                { op: "fol.override", dx: v }])} />
            <NumField label="dy" value={spec.override.dy}
              disabled={dis || !spec.override.enabled}
              onCommit={(v) => void folOps([
                { op: "fol.override", dy: v }])} />
            <NumField label="zoom ×" value={spec.override.zoom_scale}
              disabled={dis || !spec.override.enabled}
              onCommit={(v) => void folOps([
                { op: "fol.override", zoom_scale: v }])} />
          </div>

          {/* ── composition-space overlay (schematic; anchor drag
               * commits a governed fol.anchor op) ── */}
          <div className="mt-2">
            <FollowViewport camera={cam} spec={spec}
              evaluated={ev}
              channelFrame={live?.resolution?.channel_frame
                ?? Math.max(0, tlFrame)}
              pathDoc={followPathDoc} camPathDoc={camPathDoc}
              compW={compW} compH={compH} busy={dis}
              onCommit={folOps} onIssue={setIssue} />
          </div>

          {/* ── live authoring evaluation at the playhead ── */}
          <div className="mt-2 rounded border border-line bg-card p-1.5
            text-[11px]" data-testid="follow-eval">
            <span className="text-faint">
              Evaluated @tl {tlFrame} — deterministic reconstruction
            </span>
            {!ev ? (
              <p className="text-faint">
                {follow.enabled
                  ? (live?.resolution?.camera_id
                     ? "no evaluation at this frame"
                     : "no active camera resolves at this frame")
                  : "disabled — evaluation is inert"}
              </p>
            ) : (
              <p className="font-mono text-muted"
                data-testid="follow-eval-status">
                {ev.status}
                {ev.status === "resolved" && (
                  <>
                    {" · offset ("}{fmt(ev.offset?.[0])}
                    {", "}{fmt(ev.offset?.[1])}{")"}
                    {" · zoom "}{fmt(ev.zoom)}
                    {" · targets "}
                    {ev.targets.filter((t) => t.available).length}
                    {"/"}{ev.targets.length}
                  </>
                )}
                {ev.status === "refused" && ev.reason && (
                  <span className="text-amber-200"> — {ev.reason}</span>)}
                {ev.diagnostics.truncated && (
                  <span className="text-amber-200"> · window bounded</span>)}
              </p>
            )}
          </div>
        </>
      )}

      {follows != null && !follow && (
        <p className="mt-1.5 text-[10px] text-faint">
          This camera has no follow — create one to author target
          pursuit.
        </p>
      )}
      {issue && (
        <p className="mt-1.5 text-[11px] text-amber-200"
          data-testid="follow-issue">{issue}</p>)}
      {error && (
        <p className="mt-1.5 text-[11px] text-red-300"
          role="alert" data-testid="follow-error">{error}</p>)}
    </div>
  );
}
