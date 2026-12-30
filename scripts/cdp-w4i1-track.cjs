// W4-I1 Class-U/V actual-WebView2 tracking-controls qualification
// harness (AVEP-4-I1 §18.2). Real runtime: Tauri WebView2 debug exe
// (CDP :9227) + vite dev (:1420, THIS worktree's frontend) + THIS
// worktree's backend sidecar (ATOMIC_* env overrides) + isolated
// data dir.
//
// Deterministic fixture (independently declared trajectory — the
// expected geometry never comes from the tracker): 160x96 @24fps,
// 48 frames, textured box (white + gray notch — a uniform patch is
// degenerate for NCC) with top-left x(n) = 72 + n, y = 40, so the
// DECLARED center is (80 + n, 48) and frame 0 anchors at the exact
// source center the create button defaults to. Encoded h264 via the
// approved ffmpeg.
//
// Class-U purposes qualified here (§18.2):
//   1 actual initial tracking controls (panel, create, list, select)
//   2 target selection (track row select + method/state surfaces)
//   3 independently supported frame inspection (live eval + obs strip
//     verified against the declared trajectory)
//   4 manual correction (pin corrected point + mark lost — user
//     authority rows)
//   5 proposal and commitment workflow (track.run preview -> Queue
//     job -> real tracking job -> results proposal -> Apply results)
//
// Env admission: W4I1_RESERVE_TOKENS = comma-separated guard tokens,
// one unit per counted WebView2 boot. A refused admission aborts
// before launch — there is no invocation path bypassing the guard.
//
// Usage: node cdp-w4i1-track.cjs [PORT] [OUT] [FFMPEG_BIN] [EXE]
const fs = require("fs");
const path = require("path");
const { execFileSync, spawn } = require("child_process");

const PORT = process.argv[2] || "9227";
const RUN = `w4i1-${Date.now()}`;
const OUT = process.argv[3]
  ? path.join(process.argv[3], RUN)
  : `docs/w4i1-evidence/out/${RUN}`;
const FFMPEG_BIN = process.argv[4]
  || path.resolve("../AtomicAIStudio/backend/vendor/ffmpeg/bin");
const EXE = process.argv[5]
  || path.resolve(
    "../AtomicAIStudio/apps/desktop/src-tauri/target/debug/atomic-dream-engine.exe");
const WORKTREE = "C:\\Projects\\atomic-ai-studio\\AtomicAIStudio-w4i1";
const BACKEND = path.join(WORKTREE, "backend");
const DESKTOP = path.join(WORKTREE, "apps", "desktop");
const PY = path.resolve(
  "C:/Projects/atomic-ai-studio/AtomicAIStudio/backend/.venv/Scripts/python.exe");

const GUARD = path.resolve(
  "C:/Projects/atomic-ai-studio/AtomicAIStudio-avep3i4/docs/i4-evidence/avep4-i1/w4i1_guard.py");
const RESERVE_TOKENS = (process.env.W4I1_RESERVE_TOKENS || "")
  .split(",").map((s) => s.trim()).filter(Boolean);
const guardAdmit = (token) => {
  if (!token) return { ok: false, why: "no reservation token provided" };
  try {
    const aid = execFileSync(PY, [GUARD, "admit", token],
      { encoding: "utf-8" }).trim();
    return { ok: true, aid };
  } catch (e) {
    return { ok: false, why: String(e.stderr || e).slice(0, 200) };
  }
};

const DATA_DIR = path.join(
  process.env.TEMP || "C:/Temp", `atomic-w4i1-cdp-${Date.now()}`);
const SIDE_TOKEN = `w4i1cdp-${Date.now()}`;
let API = "http://127.0.0.1:8788", TOKEN = "dev";

/* Declared fixture geometry — 160x96, 48 frames @24fps. */
const FW = 160, FH = 96, NF = 48;
const boxAt = (n) => ({ x: 72 + n, y: 40, w: 16, h: 16 });
const centerAt = (n) => ({ x: 80 + n, y: 48 });
const TOL_PX = 2.0;

fs.mkdirSync(OUT, { recursive: true });
const LOG = []; let STEP = 0;
const step = (m) => { STEP += 1; console.log(`[${STEP}] ${m}`); LOG.push(`[${STEP}] ${m}`); };
const ok = (m) => { console.log(`   OK — ${m}`); LOG.push(`   OK — ${m}`); };

let _id = 0; const _pend = new Map();
let ws;
const send = (m, pr = {}) => new Promise((res, rej) => {
  const i = ++_id; _pend.set(i, { res, rej, m });
  ws.send(JSON.stringify({ id: i, method: m, params: pr }));
  setTimeout(() => { if (_pend.has(i)) { _pend.get(i).rej(new Error("timeout " + m)); _pend.delete(i); } }, 120000);
});
const evalJs = async (expr) => {
  let last;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await send("Runtime.evaluate",
        { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails)
        throw new Error("js: " + JSON.stringify(r.exceptionDetails).slice(0, 300));
      return r.result && r.result.value;
    } catch (e) {
      last = e;
      if (!/Object reference chain|context|Execution context|Cannot read properties of undefined/.test(e.message))
        throw e;
      await sleep(400);
    }
  }
  throw last;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (method, p, body) => {
  const r = await fetch(`${API}${p}`, {
    method, headers: { "Content-Type": "application/json", "X-Atomic-Token": TOKEN },
    body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`api ${method} ${p}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
};
const commit = async (pid, type, payload) => {
  const proj = await api("GET", `/api/projects/${pid}`);
  return api("POST", `/api/projects/${pid}/commands/commit`, {
    command_type: type, payload, scope: "project", origin: "audit",
    expected_revision: proj.revision,
    idempotency_key: `w4i1-${type}-${Date.now()}-${Math.random()}` });
};
const detail = (pid, tid) => api("GET", `/api/projects/${pid}/timelines/${tid}`);
const waitJob = async (pid, jobId, tries = 360) => {
  for (let i = 0; i < tries; i++) {
    const j = (await api("GET", `/api/projects/${pid}/jobs`))
      .find((x) => x.id === jobId);
    if (j && (j.status === "succeeded" || j.status === "failed"
        || j.status === "cancelled")) return j;
    await sleep(500);
  }
  throw new Error(`job ${jobId} never settled`);
};

/* ── PGM fixture: textured box on 0x18 background ── */
function pgmFrame(n) {
  const px = Buffer.alloc(FW * FH, 0x18);
  const b = boxAt(n);
  for (let y = b.y; y < b.y + b.h; y++)
    for (let x = b.x; x < b.x + b.w; x++) px[y * FW + x] = 235;
  const nw = Math.max(2, (b.w / 3) | 0), nh = Math.max(2, (b.h / 3) | 0);
  for (let y = b.y + 2; y < b.y + 2 + nh; y++)
    for (let x = b.x + 2; x < b.x + 2 + nw; x++) px[y * FW + x] = 0x60;
  return Buffer.concat([Buffer.from(`P5\n${FW} ${FH}\n255\n`), px]);
}
const ffmpeg = (args) => execFileSync(
  `${FFMPEG_BIN}\\ffmpeg.exe`, args, { stdio: "ignore" });
const ffprobe = (mp4) => JSON.parse(execFileSync(
  `${FFMPEG_BIN}\\ffprobe.exe`, ["-v", "error", "-print_format", "json",
    "-show_streams", "-show_format", mp4]).toString());

/* ── DOM helpers ── */
const clickSel = (sel) => evalJs(`(() => {
  const e = document.querySelector(${JSON.stringify(sel)});
  if (e) { e.click(); return true; } return false; })()`);
const has = (sel) => evalJs(`!!document.querySelector(${JSON.stringify(sel)})`);
const text = (sel) => evalJs(`(() => {
  const e = document.querySelector(${JSON.stringify(sel)});
  return e ? e.textContent : null; })()`);
const setInput = (label, value) => evalJs(`(() => {
  const e = document.querySelector(${JSON.stringify(`input[aria-label="${label}"]`)});
  if (!e) return false;
  const s = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype, "value").set;
  s.call(e, ${JSON.stringify(value)});
  e.dispatchEvent(new Event("input", { bubbles: true }));
  return true; })()`);
const waitSel = async (sel, tries = 60, ms = 500) => {
  for (let i = 0; i < tries; i++) {
    if (await has(sel)) return true;
    await sleep(ms);
  }
  return false;
};
const setPlayhead = (frame) => evalJs(`(async () => {
  const { useApp } = await import("/src/stores/appStore.ts");
  useApp.setState({ editFrame: ${frame} });
  return true; })()`);

/* ── runtime management ── */
let viteProc = null, appProc = null;
const killPid = (pid) => {
  if (!pid) return;
  try { execFileSync("taskkill", ["/PID", String(pid), "/F", "/T"],
    { stdio: "ignore" }); } catch { /* already gone */ }
};
const killApp = () => {
  try { execFileSync("taskkill", ["/F", "/IM", "atomic-dream-engine.exe"],
    { stdio: "ignore" }); } catch { /* */ }
};
/* A stale vite on :1420 serving ANOTHER worktree must be evicted —
 * strictPort fails silently-then-succeeds (the port answers) and the
 * app mounts a foreign build. Fail closed: clear :1420 first. */
const freePort = (port) => {
  try {
    const out = execFileSync("netstat", ["-ano"],
      { encoding: "utf-8" });
    for (const ln of out.split("\n")) {
      if (ln.includes(`:${port}`) && ln.includes("LISTEN")) {
        const pid = ln.trim().split(/\s+/).pop();
        try { execFileSync("taskkill", ["/PID", pid, "/F", "/T"],
          { stdio: "ignore" }); } catch { /* */ }
      }
    }
  } catch { /* */ }
};
async function launchApp() {
  appProc = spawn(EXE, [], { detached: true, stdio: "ignore",
    env: { ...process.env,
      ATOMIC_BACKEND_DIR: BACKEND,
      ATOMIC_PYTHON: PY,
      ATOMIC_DATA_DIR: DATA_DIR,
      ATOMIC_SIDECAR_TOKEN: SIDE_TOKEN,
      ATOMIC_FFMPEG: `${FFMPEG_BIN}\\ffmpeg.exe`,
      ATOMIC_FFPROBE: `${FFMPEG_BIN}\\ffprobe.exe`,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
        `--remote-debugging-port=${PORT} `
        + "--autoplay-policy=no-user-gesture-required" } });
  appProc.unref();
}
async function attachWs() {
  for (let i = 0; i < 120; i++) {
    try {
      const targets = await fetch(`http://127.0.0.1:${PORT}/json`)
        .then((r) => r.json());
      const page = targets.find((t) => t.type === "page");
      if (page) {
        ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
        ws.onmessage = (ev) => {
          const m = JSON.parse(ev.data);
          if (m.id && _pend.has(m.id)) {
            const { res, rej, m: meth } = _pend.get(m.id);
            _pend.delete(m.id);
            m.error
              ? rej(new Error(`${m.error.message} [${meth}]`))
              : res(m.result);
          }
        };
        return;
      }
    } catch { /* not up yet */ }
    await sleep(500);
  }
  throw new Error("no page target on the debug endpoint");
}
async function discoverBackend() {
  for (let i = 0; i < 90; i++) {
    try {
      const info = await evalJs(`(async () => {
        const { getBackendInfo } = await import("/src/api/client.ts");
        return await getBackendInfo(); })()`);
      if (info && info.baseUrl) {
        API = info.baseUrl; TOKEN = info.token; return;
      }
    } catch { /* app still booting */ }
    await sleep(1000);
    if (i === 89) throw new Error("backend info never readable in-page");
  }
}
async function launchVite() {
  const viteJs = path.join(DESKTOP, "node_modules", "vite", "bin", "vite.js");
  const log = fs.openSync(`${OUT}\\vite.log`, "w");
  viteProc = spawn(process.execPath,
    [viteJs, "--port", "1420", "--strictPort"],
    { cwd: DESKTOP, detached: true, stdio: ["ignore", log, log] });
  viteProc.unref();
  for (let i = 0; i < 90; i++) {
    try {
      const r = await fetch("http://localhost:1420/");
      if (r.ok) return;
    } catch { /* */ }
    await sleep(500);
  }
  throw new Error("vite dev never came up on :1420");
}

let REPORT = null;
async function main() {
  const report = { run: RUN, checks: [], runtime: {}, objectives: {},
    measurements: {}, fixture: { w: FW, h: FH, frames: NF,
      trajectory: "center(n) = (80+n, 48)", tol_px: TOL_PX } };
  REPORT = report;
  const chk = (name, cond, extra = "") => {
    report.checks.push([name, !!cond, String(extra).slice(0, 300)]);
    ok(`${name}: ${cond ? "OK" : "FAIL"} ${String(extra).slice(0, 200)}`);
    if (!cond) report.failed = (report.failed || 0) + 1;
  };
  const obj = (n, m) => { report.objectives[n] = m; };
  const meas = (n, m) => { report.measurements[n] = m;
    LOG.push(`   meas ${n}=${JSON.stringify(m).slice(0, 2000)}`); };

  /* ---------- 0. runtime ---------- */
  step("0) runtime — vite dev :1420 + WebView2 debug exe + w4i1 sidecar");
  killApp(); freePort(1420); await sleep(2000);
  await launchVite();
  ok("vite dev serving :1420");
  /* fail closed: the served worktree MUST contain the W4-I1 code —
   * a foreign build answers :1420 identically. */
  const mod = await fetch(
    "http://localhost:1420/src/features/workspace/anim/AnimationPage.tsx")
    .then((r) => r.text()).catch(() => "");
  if (!mod.includes("TrackPanel")) {
    console.log("REFUSED: :1420 serves a build without TrackPanel — "
      + "wrong worktree; aborting before counted launch");
    killPid(viteProc && viteProc.pid); process.exit(2);
  }
  ok("served AnimationPage contains TrackPanel (correct worktree)");
  const admBoot = guardAdmit(RESERVE_TOKENS[0]);
  if (!admBoot.ok) {
    fs.writeFileSync(`${OUT}\\report.json`, JSON.stringify(report, null, 2));
    console.log(`REFUSED pre-boot admission: ${admBoot.why} — aborting `
      + `before any counted launch`);
    killPid(viteProc && viteProc.pid);
    process.exit(2);
  }
  const ADMISSIONS = [admBoot.aid];
  await launchApp();
  await attachWs();
  await send("Page.enable");
  await discoverBackend();
  const health = await api("GET", "/health");
  ok(`backend ${health.version || "?"} @ ${API} — worktree sidecar`);
  report.runtime = { api: API, ffmpeg_bin: FFMPEG_BIN, exe: EXE,
    data_dir: DATA_DIR, worktree: WORKTREE, admissions: ADMISSIONS,
    reserve_tokens: RESERVE_TOKENS,
    ffmpeg_version: execFileSync(`${FFMPEG_BIN}\\ffmpeg.exe`,
      ["-version"], { encoding: "utf-8" }).split("\n")[0] };
  chk("runtime — vite + WebView2 + w4i1 sidecar healthy",
    !!health, `${API} v${health.version || "?"}`);

  /* ---------- 1. fixture ---------- */
  step("1) fixture — textured moving box, declared trajectory");
  const MD = `${OUT}\\media`; fs.mkdirSync(MD, { recursive: true });
  const dirF = `${MD}\\src.d`; fs.mkdirSync(dirF, { recursive: true });
  for (let n = 0; n < NF; n++)
    fs.writeFileSync(`${dirF}\\f${String(n).padStart(4, "0")}.pgm`,
      pgmFrame(n));
  const vid = `${MD}\\w4track.mp4`;
  ffmpeg(["-y", "-v", "error", "-framerate", "24",
    "-i", `${dirF}\\f%04d.pgm`,
    "-c:v", "libopenh264", "-pix_fmt", "yuv420p", vid]);
  const pr = ffprobe(vid);
  const vstr = pr.streams.find((s) => s.codec_type === "video");
  ok(`fixture ${vstr.codec_name} ${vstr.width}x${vstr.height} `
    + `${vstr.nb_frames}f ${vstr.r_frame_rate}`);
  chk("fixture — h264 160x96 48f @24fps",
    vstr.width === FW && vstr.height === FH
    && Number(vstr.nb_frames) === NF,
    `${vstr.codec_name} ${vstr.width}x${vstr.height} ${vstr.nb_frames}f`);

  /* ---------- 2. project + import + timeline + clip ---------- */
  step("2) project + import + timeline + clip (API setup)");
  const p = await api("POST", "/api/projects",
    { name: `W4I1-${Date.now()}` });
  const ra = await commit(p.id, "asset.import",
    { source_path: path.resolve(vid), kind: "video" });
  await waitJob(p.id, ra.job_id);
  const assets = (await api("GET",
    `/api/projects/${p.id}/assets?limit=50`)).items;
  const aVid = assets.find((a) => a.name.includes("w4track"));
  chk("asset imported + probed", !!aVid, aVid && aVid.id.slice(-8));
  await commit(p.id, "timeline.create",
    { name: "W4TL", fps_num: 24, fps_den: 1 });
  const tl = (await api("GET", `/api/projects/${p.id}/timelines`))
    .find((t) => t.name === "W4TL");
  let d = await detail(p.id, tl.id);
  const v1 = d.tracks.find((t) => t.kind === "video");
  await commit(p.id, "timeline.clip.insert", {
    timeline_id: tl.id, track_id: v1.id, asset_id: aVid.id,
    start_frames: 0, in_frame: 0, out_frame: NF,
    allow_duplicate: true,
    expected_timeline: { id: tl.id, revision: d.revision } });
  d = await detail(p.id, tl.id);
  const clip = d.clips[0];
  chk("clip pinned [0,48) on V1", !!clip && clip.out_frame === NF,
    clip && `${clip.id.slice(-6)} ${clip.in_frame}–${clip.out_frame}`);

  /* ---------- 3. navigate UI -> animation page -> clip -> panel ── */
  step("3) UI — animation workspace + clip selection + track panel");
  /* The boot effect parses the hash once — set it, then reload so
   * the fresh boot lands on the animation workspace (single project
   * => currentProjectId resolves to ours). */
  await evalJs(`location.hash = "#project/animation"; true`);
  await send("Page.reload", { ignoreCache: false });
  await sleep(2500);
  for (let i = 0; i < 40; i++) {
    if (await has('[data-testid="animation-page"]')) break;
    await sleep(500);
    if (i === 39) throw new Error("animation page never mounted");
  }
  chk("animation workspace mounted", true);
  /* select the timeline in the left rail */
  for (let i = 0; i < 30; i++) {
    const found = await evalJs(`(() => {
      const b = [...document.querySelectorAll("button")]
        .find(e => e.textContent.trim().startsWith("W4TL"));
      if (b) { b.click(); return true; } return false; })()`);
    if (found) break;
    await sleep(500);
    if (i === 29) throw new Error("W4TL never listed");
  }
  for (let i = 0; i < 30; i++) {
    const found = await evalJs(`(() => {
      const b = [...document.querySelectorAll(
        '[data-testid="clip-rail"] button')]
        .find(e => (e.title || "").startsWith(
          ${JSON.stringify(clip.id)}));
      if (b) { b.click(); return true; } return false; })()`);
    if (found) break;
    await sleep(500);
    if (i === 29) throw new Error("clip row never listed");
  }
  const panelUp = await waitSel('[data-testid="track-panel"]', 40);
  chk("track panel mounted on clip selection", panelUp);

  /* ---------- 4. initial controls: create + list + select ── */
  step("4) controls — create disabled track, list, select");
  await setPlayhead(0); await sleep(300);
  chk("create control present", await has('[data-testid="track-create"]'));
  await clickSel('[data-testid="track-create"]');
  let rows = null;
  for (let i = 0; i < 40; i++) {
    rows = await api("GET", `/api/projects/${p.id}/tracks`).catch(() => null);
    if (rows && rows.length === 1) break;
    await sleep(400);
  }
  chk("track.create committed via panel (disabled point track)",
    rows && rows.length === 1 && rows[0].kind === "point"
      && rows[0].enabled === false,
    rows && `${rows.length} track(s)`);
  const trk = rows[0];
  const anch = trk.doc && trk.doc.anchor;
  meas("created-track", { id: trk.id.slice(-8), kind: trk.kind,
    anchor: anch, enabled: trk.enabled });
  chk("anchor = source center at frame 0 (declared box center)",
    anch && anch.frame === 0
    && Math.abs(anch.point[0] - 80) <= 1
    && Math.abs(anch.point[1] - 48) <= 1,
    JSON.stringify(anch));
  /* select the row in the list */
  const selBtn = `[data-testid="track-select-${trk.id.slice(-6)}"]`;
  chk("track row listed in panel", await waitSel(selBtn, 30));
  await clickSel(selBtn);
  chk("track selected — state surface shows revision",
    (await waitSel('[data-testid="track-state"]', 20))
    && /rev \d+/.test(await text('[data-testid="track-state"]') || ""));
  /* enable via the toggle */
  await clickSel('[data-testid="track-enable-toggle"]');
  let trk2 = null;
  for (let i = 0; i < 30; i++) {
    trk2 = (await api("GET", `/api/projects/${p.id}/tracks`))[0];
    if (trk2.enabled) break;
    await sleep(300);
  }
  chk("enable toggle committed (enabled=true)", trk2.enabled === true);

  /* ---------- 5. independent frame inspection ── */
  step("5) frame inspection — live eval vs declared trajectory");
  await setPlayhead(0); await sleep(900);
  const evalTxt = await text('[data-testid="track-eval-status"]');
  chk("live eval at frame 0 reports the anchor observation",
    !!evalTxt && /\(80\.?\d*, 48/.test(evalTxt), evalTxt);
  /* move the playhead — eval is source-relative and the tracker has
   * not run yet, so at f6 the eval must NOT fabricate a position
   * (anchor lives at 0; rows only appear after the run). */
  await setPlayhead(6); await sleep(900);
  const evalTxt6 = await text('[data-testid="track-eval-status"]');
  chk("pre-run eval at f6 is honest (no fabricated position)",
    !!evalTxt6 && /unavailable|lost|anchor|interp/i.test(evalTxt6)
      && !/observed/.test(evalTxt6), evalTxt6);

  /* ---------- 6. manual correction — user authority rows ── */
  step("6) manual correction — pin corrected point + mark lost");
  await setPlayhead(3); await sleep(700);
  await setInput("Correction x", "82"); await sleep(150);
  await setInput("Correction y", "50"); await sleep(150);
  await clickSel('[data-testid="track-correct-apply"]');
  let doc1 = null;
  for (let i = 0; i < 40; i++) {
    doc1 = await api("GET",
      `/api/projects/${p.id}/tracks/${trk.id}`).catch(() => null);
    const hit = doc1 && doc1.doc && doc1.doc.observations
      && doc1.doc.observations.find((o) => o.frame === 3
        && o.kind === "corrected");
    if (hit) break;
    await sleep(300);
  }
  const corrRow = doc1.doc.observations.find((o) => o.frame === 3
    && o.kind === "corrected");
  chk("corrected row committed at f3 = (82,50) user authority",
    !!corrRow && Math.abs(corrRow.point[0] - 82) < 0.01
    && Math.abs(corrRow.point[1] - 50) < 0.01,
    corrRow && JSON.stringify(corrRow));
  chk("corrections surface lists the pinned row",
    await waitSel('[data-testid="track-corrections"]', 30));
  await setPlayhead(5); await sleep(700);
  await clickSel('[data-testid="track-mark-lost"]');
  let doc2 = null;
  for (let i = 0; i < 40; i++) {
    doc2 = await api("GET",
      `/api/projects/${p.id}/tracks/${trk.id}`).catch(() => null);
    if (doc2 && doc2.doc && doc2.doc.observations
        && doc2.doc.observations.some((o) => o.frame === 5
          && o.kind === "lost")) break;
    await sleep(300);
  }
  chk("mark-lost committed at f5",
    doc2.doc.observations.some((o) => o.frame === 5 && o.kind === "lost"));

  /* ---------- 7. proposal + commitment workflow ── */
  step("7) proposal/commit — track.run preview -> job -> apply");
  await setInput("From source frame", "0"); await sleep(150);
  await setInput("To source frame", "48"); await sleep(150);
  await clickSel('[data-testid="track-run-preview"]');
  const propUp = await waitSel('[data-testid="track-run-proposal"]', 40);
  chk("track.run preview produced a governed proposal card", propUp);
  /* Queue job */
  const queued = await evalJs(`(() => {
    const b = [...document.querySelectorAll(
      '[data-testid="track-run-proposal"] button')]
      .find(e => e.textContent.trim() === "Queue job");
    if (b) { b.click(); return true; } return false; })()`);
  chk("'Queue job' commits track.run (job launches)", queued);
  /* wait for the tracking job to settle — find it on the API */
  let job = null;
  for (let i = 0; i < 240; i++) {
    const jobs = await api("GET", `/api/projects/${p.id}/jobs`);
    job = jobs.filter((j) => j.adapter_id === "ops.track.run")
      .sort((a, b) => (a.id < b.id ? 1 : -1))[0];
    if (job && (job.status === "succeeded" || job.status === "failed"
        || job.status === "cancelled")) break;
    await sleep(500);
  }
  chk("tracking job executed on real decoded media",
    job && job.status === "succeeded",
    job && `${job.id.slice(-8)} ${job.status}`);
  meas("track-job", job && { status: job.status,
    progress: job.progress });
  /* The store's job rows may predate result_json — force a jobs
   * re-hydrate so the results proposal can bind. */
  await evalJs(`(async () => {
    const { useApp } = await import("/src/stores/appStore.ts");
    await useApp.getState().hydrateJobs(); return true; })()`);
  /* proposal review -> apply */
  const resUp = await waitSel('[data-testid="track-results"]', 60);
  chk("results proposal surfaced (rows + interval + sha256)", resUp);
  await clickSel('[data-testid="track-results-preview"]');
  chk("apply preview card produced", await waitSel(
    '[data-testid="track-apply-proposal"]', 40));
  const applied = await evalJs(`(() => {
    const b = [...document.querySelectorAll(
      '[data-testid="track-apply-proposal"] button')]
      .find(e => e.textContent.trim() === "Apply results");
    if (b) { b.click(); return true; } return false; })()`);
  chk("'Apply results' commits track.results.apply", applied);

  /* ---------- 8. authoritative outcome vs declared trajectory ── */
  step("8) committed observations vs declared trajectory");
  let doc3 = null;
  for (let i = 0; i < 40; i++) {
    doc3 = await api("GET",
      `/api/projects/${p.id}/tracks/${trk.id}`).catch(() => null);
    if (doc3 && doc3.doc && doc3.doc.observations
        && doc3.doc.observations.filter((o) => o.kind === "observed")
            .length >= 40) break;
    await sleep(400);
  }
  const obs = doc3.doc.observations;
  const observed = obs.filter((o) => o.kind === "observed");
  chk("engine rows committed — observed coverage across the interval",
    observed.length >= 40, `${observed.length} observed / ${obs.length}`);
  const stillCorrected = obs.find((o) => o.frame === 3
    && o.kind === "corrected");
  chk("user correction at f3 survived the apply (never overwritten)",
    !!stillCorrected && Math.abs(stillCorrected.point[0] - 82) < 0.01);
  const stillLost = obs.find((o) => o.frame === 5 && o.kind === "lost");
  chk("user lost-mark at f5 survived the apply", !!stillLost);
  /* trajectory accuracy on sampled observed frames */
  const errs = [];
  for (const n of [1, 8, 15, 22, 30, 40, 47]) {
    const r = obs.find((o) => o.frame === n && o.kind === "observed");
    if (!r || !r.point) { errs.push({ n, err: null }); continue; }
    const c = centerAt(n);
    errs.push({ n, err: +Math.hypot(r.point[0] - c.x,
      r.point[1] - c.y).toFixed(2) });
  }
  meas("trajectory-errors", errs);
  chk("sampled observed rows within TOL of declared centers",
    errs.every((e) => e.err !== null && e.err <= TOL_PX),
    JSON.stringify(errs));
  /* obs strip reflects committed rows near the playhead */
  await setPlayhead(10); await sleep(900);
  const strip = await text('[data-testid="track-obs-strip"]');
  chk("observation strip shows committed rows at the playhead",
    !!strip && /f\d+:obs/.test(strip), strip);
  obj("class-U-purposes", {
    controls: "create/list/select/enable/method surfaces exercised",
    selection: `track ${trk.id.slice(-8)} selected; rev surfaced`,
    inspection: "live eval verified vs declared geometry at f0; honest pre-run state at f6",
    correction: "pin(82,50)@f3 + mark-lost@f5 committed + survived apply",
    workflow: "preview -> queue -> real job -> proposal -> apply" });

  /* ---------- report ---------- */
  fs.writeFileSync(`${OUT}\\report.json`, JSON.stringify(report, null, 2));
  fs.writeFileSync(`${OUT}\\log.txt`, LOG.join("\n") + "\n");
  const failed = report.checks.filter(([, c]) => !c);
  console.log(`\n${failed.length ? "FAIL" : "PASS"} — ${report.checks.length - failed.length}/${report.checks.length} checks → ${OUT}`);
  if (failed.length) {
    for (const [n] of failed) console.log(`   x ${n}`);
    killPid(appProc && appProc.pid); killPid(viteProc && viteProc.pid);
    process.exit(1);
  }
  killPid(appProc && appProc.pid); killPid(viteProc && viteProc.pid);
  process.exit(0);
}
main().catch((e) => {
  console.error("FATAL", e);
  try { fs.writeFileSync(`${OUT}\\fatal.txt`, String(e && e.stack || e)); } catch { /* */ }
  try { fs.writeFileSync(`${OUT}\\log.txt`, LOG.join("\n") + "\n"); } catch { /* */ }
  try { if (REPORT) { REPORT.fatal = String(e && e.stack || e);
    fs.writeFileSync(`${OUT}\\report.json`,
      JSON.stringify(REPORT, null, 2)); } } catch { /* */ }
  killPid(appProc && appProc.pid); killPid(viteProc && viteProc.pid);
  process.exit(1);
});
