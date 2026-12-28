/** AVEP-3-I1 — bounded spatial-motion surface.
 *
 * The full graphical motion-path editor is AVEP-3-I2; this panel
 * gives the three workspaces (Animation hosts the controls; Guided
 * Edit + Professional show the shared SpatialBadge) governed
 * inspection + configuration of the canonical path/binding model.
 * Every mutation rides UCC preview → approval → commit — nothing
 * here mutates state directly. An enabled committed binding renders
 * in the FFmpeg export; live preview shows the honest refusal
 * placeholder — surfaced, never hidden.
 */

import { useEffect, useState } from "react";
import { listSpatialPaths } from "../../../api/client";
import type {
  CommandProposal, SpatialPathRow, TimelineClip, TimelineDetail,
} from "../../../api/types";
import { useApp } from "../../../stores/appStore";
import {
  bindPayload, commitSpatial, createPathPayload, deletePathPayload,
  opDirection, opEnable, opMode, opOrientation, opProgressReset,
  opProgressSet, opStatic, previewSpatial, unbindPayload, updatePayload,
} from "./spatialBridge";
import { SpatialEditor } from "./spatial/SpatialEditor";

/** Shared status chip — Guided Edit + Professional render this so the
 * binding state is honest on every surface that reads the shared
 * timeline model. Enabled bindings announce the preview refusal
 * placeholder rather than implying rendered motion. */
export function SpatialBadge({ clip }: { clip: TimelineClip }) {
  const b = clip.spatial?.binding ?? null;
  if (!b) return null;
  return (
    <span
      data-testid="spatial-badge"
      title={b.enabled
        ? "Spatial motion bound and enabled — preview shows the " +
          "refusal placeholder; export renders the binding"
        : "Spatial motion bound (disabled — inert)"}
      className={b.enabled
        ? "text-amber-300"
        : "text-faint"}>
      {b.enabled ? "⤳ spatial·preview-ref" : "⤳ spatial·off"}
    </span>
  );
}

const LINE_GEOMETRY = (x0: number, y0: number, x1: number, y1: number) => ({
  version: 1, closed: false,
  nodes: [{ id: "n1", x: x0, y: y0 }, { id: "n2", x: x1, y: y1 }],
  segments: [{ id: "s1", kind: "linear" as const }],
});

export function SpatialPanel({ clip, detail, clipLocal, busy, onChanged }: {
  clip: TimelineClip;
  detail: TimelineDetail;
  clipLocal: number;
  busy: boolean;
  onChanged: () => Promise<unknown> | void;
}) {
  const projectId = useApp((s) => s.currentProjectId) ?? "";
  const [paths, setPaths] = useState<SpatialPathRow[] | null>(null);
  const [pathId, setPathId] = useState("");
  const [newName, setNewName] = useState("");
  const [offsetDeg, setOffsetDeg] = useState("0");
  const [staticP, setStaticP] = useState("");
  const [confirmDel, setConfirmDel] =
    useState<CommandProposal | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [localBusy, setLocalBusy] = useState(false);
  const b = clip.spatial?.binding ?? null;
  const boundPath = b ? paths?.find((p) => p.id === b.path_id) ?? null : null;
  const dis = busy || localBusy;

  async function refresh() {
    if (!projectId) return;
    try { setPaths(await listSpatialPaths(projectId)); }
    catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }
  useEffect(() => { void refresh(); }, [projectId, clip.id]);

  async function run(commit: () => Promise<unknown>): Promise<void> {
    setError(null); setLocalBusy(true);
    try {
      await commit();
      await Promise.all([refresh(), onChanged()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setLocalBusy(false); }
  }

  const ops = (...o: Parameters<typeof updatePayload>[2]) =>
    run(() => commitSpatial(projectId, "timeline.spatial.update",
      updatePayload(detail, clip.id, o)));

  return (
    <section className="mt-3 rounded border border-line bg-card p-3"
      data-testid="spatial-panel">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-faint">
        Spatial motion
        <span className="ml-2 normal-case text-faint">
          engine + binding state (AVEP-3-I1)
        </span>
      </h3>
      {b?.enabled && (
        <p className="mt-1.5 rounded border border-amber-400/40
          bg-amber-400/10 px-2 py-1 text-[11px] text-amber-200"
          data-testid="spatial-refusal-note">
          Enabled binding — the FFmpeg export renders it; live
          preview shows the refusal placeholder. The clip is never
          silently drawn as the pre-spatial result.
        </p>
      )}
      {b && (
        <div className="mt-2 text-[11px] text-muted"
          data-testid="spatial-binding-state">
          Bound to <span className="text-teal">
            {boundPath?.name ?? b.path_id}</span>
          {" · "}{b.enabled ? "enabled" : "disabled (inert)"}
          {" · "}{b.mode} progress
          {" · "}{b.direction}
          {b.orientation !== "none" &&
            ` · ${b.orientation} ${b.orientation_offset_deg}°`}
          {b.static_progress != null &&
            ` · static u=${b.static_progress}`}
          {b.keys.length > 0 && ` · ${b.keys.length} progress key(s)`}
          {" · "}{b.time_domain}
        </div>
      )}

      {/* binding controls — all governed commits */}
      <div className="mt-2 flex flex-wrap items-end gap-2 text-[11px]">
        {!b ? (
          <>
            <label className="text-muted">Path
              <select value={pathId}
                onChange={(e) => setPathId(e.target.value)}
                aria-label="Spatial path"
                className="mt-0.5 block w-44 rounded border border-line
                  bg-panel px-1 py-0.5">
                <option value="">— choose a path —</option>
                {(paths ?? []).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.closed ? "closed" : "open"})
                  </option>
                ))}
              </select>
            </label>
            <button disabled={dis || !pathId}
              onClick={() => void run(() => commitSpatial(projectId,
                "timeline.spatial.bind",
                bindPayload(detail, clip.id, pathId)))}
              title="Bind the clip to the path — commits a disabled, inert binding"
              className="rounded bg-action px-2 py-0.5 text-ink
                disabled:opacity-40">
              Bind (disabled)
            </button>
          </>
        ) : (
          <>
            <button disabled={dis}
              onClick={() => void ops(opEnable(clip.id, !b.enabled))}
              title={b.enabled
                ? "Disable — the binding stays but becomes inert"
                : "Enable — export renders it; preview shows the refusal placeholder"}
              className="rounded border border-line px-2 py-0.5 text-muted
                hover:text-fg disabled:opacity-40">
              {b.enabled ? "Disable" : "Enable"}
            </button>
            <label className="text-muted">Progress
              <select value={b.mode}
                disabled={dis}
                onChange={(e) => void ops(opMode(clip.id,
                  e.target.value as "parametric" | "distance"))}
                aria-label="Progress mode"
                className="mt-0.5 block w-28 rounded border border-line
                  bg-panel px-1 py-0.5">
                <option value="parametric">parametric</option>
                <option value="distance">distance</option>
              </select>
            </label>
            <label className="text-muted">Direction
              <select value={b.direction}
                disabled={dis}
                onChange={(e) => void ops(opDirection(clip.id,
                  e.target.value as "forward" | "reverse"))}
                aria-label="Direction"
                className="mt-0.5 block w-24 rounded border border-line
                  bg-panel px-1 py-0.5">
                <option value="forward">forward</option>
                <option value="reverse">reverse</option>
              </select>
            </label>
            <label className="text-muted">Orientation
              <select value={b.orientation}
                disabled={dis}
                onChange={(e) => void ops(opOrientation(clip.id,
                  e.target.value as "none" | "tangent",
                  Number(offsetDeg) || 0))}
                aria-label="Orientation"
                className="mt-0.5 block w-24 rounded border border-line
                  bg-panel px-1 py-0.5">
                <option value="none">none</option>
                <option value="tangent">tangent</option>
              </select>
            </label>
            <label className="text-muted">Offset°
              <input value={offsetDeg}
                onChange={(e) => setOffsetDeg(e.target.value)}
                onBlur={() => {
                  const v = Number(offsetDeg);
                  if (Number.isFinite(v) && v !== b.orientation_offset_deg) {
                    void ops(opOrientation(clip.id,
                      b.orientation as "none" | "tangent", v));
                  }
                }}
                inputMode="decimal" aria-label="Orientation offset degrees"
                className="mt-0.5 block w-16 rounded border border-line
                  bg-panel px-1 py-0.5" />
            </label>
            <label className="text-muted">Static u
              <input value={staticP}
                onChange={(e) => setStaticP(e.target.value)}
                placeholder={b.static_progress != null
                  ? String(b.static_progress) : "none"}
                inputMode="decimal" aria-label="Static progress"
                className="mt-0.5 block w-16 rounded border border-line
                  bg-panel px-1 py-0.5" />
            </label>
            <button disabled={dis || staticP === ""}
              onClick={() => {
                const v = Number(staticP);
                if (Number.isFinite(v)) void ops(opStatic(clip.id, v));
              }}
              className="rounded border border-line px-2 py-0.5 text-muted
                hover:text-fg disabled:opacity-40">
              Set static
            </button>
            <button disabled={dis}
              onClick={() => void ops(opProgressSet(clip.id, {
                frame: clipLocal, frameDomain: b.time_domain, value: 0 }))}
              title="Add a u=0 progress key at the playhead — value edits
                ride the governed progress.set op"
              className="rounded border border-line px-2 py-0.5 text-muted
                hover:text-fg disabled:opacity-40">
              Key at playhead
            </button>
            {b.keys.length > 0 && (
              <button disabled={dis}
                onClick={() => void ops(opProgressReset(clip.id,
                  { clearKeys: true }))}
                title="Remove all progress keys (keeps the binding)"
                className="rounded border border-line px-2 py-0.5 text-muted
                  hover:text-fg disabled:opacity-40">
                Clear keys
              </button>
            )}
            <button disabled={dis}
              onClick={() => void run(() => commitSpatial(projectId,
                "timeline.spatial.unbind",
                unbindPayload(detail, clip.id)))}
              title="Remove the binding — the path stays in the library"
              className="rounded border border-line px-2 py-0.5 text-muted
                hover:text-red-300 disabled:opacity-40">
              Unbind
            </button>
          </>
        )}
      </div>

      {/* path library — project entity commands (no timeline pin) */}
      <div className="mt-2 flex flex-wrap items-end gap-2 text-[11px]">
        <label className="text-muted">New path name
          <input value={newName}
            onChange={(e) => setNewName(e.target.value)}
            aria-label="New path name"
            className="mt-0.5 block w-36 rounded border border-line
              bg-panel px-1 py-0.5" />
        </label>
        <button disabled={dis || !newName.trim()}
          onClick={() => void run(() => commitSpatial(projectId,
            "spatial.path.create", createPathPayload(newName.trim(),
              LINE_GEOMETRY(0, 0, 400, 0))))}
          title="Create a 2-node open line path in composition coordinates —
            edit geometry through spatial.path.update"
          className="rounded border border-line px-2 py-0.5 text-muted
            hover:text-fg disabled:opacity-40">
          Create line path
        </button>
        {pathId && (
          <button disabled={dis}
            onClick={async () => {
              setError(null); setLocalBusy(true);
              try {
                setConfirmDel(await previewSpatial(projectId,
                  "spatial.path.delete", deletePathPayload(pathId)));
              } catch (e) {
                setError(e instanceof Error ? e.message : String(e));
              } finally { setLocalBusy(false); }
            }}
            title="Preview deleting the selected path (refuses while bound)"
            className="rounded border border-line px-2 py-0.5 text-muted
              hover:text-red-300 disabled:opacity-40">
            Delete path…
          </button>
        )}
      </div>

      {/* staged delete approval — the planner's summary + warnings are
          shown verbatim before the commit is allowed through */}
      {confirmDel && (
        <div className="mt-2 rounded border border-red-400/40 bg-panel p-2
          text-[11px]" data-testid="spatial-delete-proposal">
          <p className="text-red-300">{confirmDel.summary}</p>
          {confirmDel.warnings.map((w, i) => (
            <p key={i} className="mt-0.5 text-amber-200">⚠ {w}</p>
          ))}
          <div className="mt-1.5 flex gap-2">
            <button disabled={dis}
              onClick={() => void run(async () => {
                setConfirmDel(null);
                await commitSpatial(projectId, "spatial.path.delete",
                  deletePathPayload(pathId));
                setPathId("");
              })}
              className="rounded bg-red-500/80 px-2 py-0.5 text-ink
                disabled:opacity-40">
              Apply delete
            </button>
            <button onClick={() => setConfirmDel(null)}
              className="rounded border border-line px-2 py-0.5 text-muted">
              Cancel
            </button>
          </div>
        </div>
      )}

      {paths != null && paths.length === 0 && (
        <p className="mt-2 text-[10px] text-faint">
          The path library is empty — create a path, then bind it.
        </p>
      )}
      {error && (
        <p className="mt-2 text-[11px] text-red-300" role="alert">{error}</p>
      )}

      {/* AVEP-3-I2 — professional path editor: mounted for the
          selected library path (or the clip's bound path). Committed
          enabled bindings render in export; preview shows the refusal
          placeholder — the canvas is schematic, not rendered
          playback. */}
      {(() => {
        const editPath = b
          ? boundPath
          : paths?.find((p) => p.id === pathId) ?? null;
        return editPath ? (
          <SpatialEditor path={editPath} clip={clip} detail={detail}
            clipLocal={clipLocal} busy={dis}
            onChanged={async () => {
              /* the editor's own commits bump path.revision — the
               * panel's paths list must refetch or every subsequent
               * commit pins a stale expected_path_revision and is
               * honestly refused (422 revision conflict). */
              await Promise.all([refresh(), onChanged()]);
            }} />
        ) : null;
      })()}
    </section>
  );
}
