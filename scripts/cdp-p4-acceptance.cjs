// AVEP-P4 acceptance — rendered-segment interactive preview, real
// runtime. Tauri WebView2 host (debug exe, CDP :9227) + vite dev
// (:1420) + THIS worktree's backend sidecar (ATOMIC_* env overrides)
// + isolated data dir. Deterministic fixtures:
//   · counter video — frame index encoded as an 8×2 luminance
//     bit-grid at 1280×720: canvas readback recovers WHICH decoded
//     frame is painted (rVFC-verified frame identity)
//   · 40×30 magenta marker on a LINEAR SPATIAL PATH — spatial eval is
//     engine-only (the interactive composite never walks paths), so a
//     moving centroid proves the presented pixels came from the
//     rendered segment, not the interactive fallback
//   · 440Hz wav — the original-source audio clock stays authoritative
//     under segment playback (segments are video-only)
// Objectives (Package I "early actual desktop qualification"):
//    1 governed preview request/approval   2 rendered-motion render
//    3 verified decoded presentation       4 seek + frame-step
//    5 playback across segment boundary    6 quality-profile select
//    7 cache hit + reuse                   8 timeline-edit invalidate
//    9 stale/unavailable honesty          10 cancel + obsolete req
//   11 assistant defaults + overrides     12 project/timeline isolation
//   13 explicit refusal                  14 restart / cache recovery
// Usage: node scripts/cdp-p4-acceptance.cjs [PORT] [OUT] [FFMPEG_BIN] [EXE]
const fs = require("fs");
const path = require("path");
const { execFileSync, spawn } = require("child_process");

const PORT = process.argv[2] || "9227";
const RUN = `p4run-${Date.now()}`;
const OUT = process.argv[3]
  ? path.join(process.argv[3], RUN)
  : `docs/p4-evidence/${RUN}`;
const FFMPEG_BIN = process.argv[4]
  || path.resolve("../AtomicAIStudio/backend/vendor/ffmpeg/bin");
const EXE = process.argv[5]
  || path.resolve(
    "../AtomicAIStudio/apps/desktop/src-tauri/target/debug/atomic-dream-engine.exe");
const WORKTREE = path.resolve(__dirname, "..");
const BACKEND = path.join(WORKTREE, "backend");
const DESKTOP = path.join(WORKTREE, "apps", "desktop");
const PY = path.resolve(
  "../AtomicAIStudio/backend/.venv/Scripts/python.exe");
const DATA_DIR = path.join(
  process.env.TEMP || "C:/Temp", `atomic-p4-cdp-${Date.now()}`);
const SIDE_TOKEN = `p4cdp-${Date.now()}`;
let API = "http://127.0.0.1:8788", TOKEN = "dev";

fs.mkdirSync(OUT, { recursive: true });
const LOG = []; let STEP = 0;
const step = (m) => { STEP += 1; console.log(`[${STEP}] ${m}`); LOG.push(`[${STEP}] ${m}`); };
const ok = (m) => { console.log(`   OK — ${m}`); LOG.push(`   OK — ${m}`); };

let _id = 0; const _pend = new Map();
let ws;
const send = (m, pr = {}) => new Promise((res, rej) => {
  const i = ++_id; _pend.set(i, { res, rej, m });
  ws.send(JSON.stringify({ id: i, method: m, params: pr }));
  setTimeout(() => { if (_pend.has(i)) { _pend.get(i).rej(new Error("timeout " + m)); _pend.delete(i); } }, 90000);
});
const evalJs = async (expr) => {
  // Expressions touching the page hook wait out remount gaps — the
  // player effect deletes and re-adds __p1Preview across React commits
  // (profile/mode switches), so a bare read can land in the gap.
  if (expr.includes("__p1Preview")) {
    for (let i = 0; i < 100; i++) {
      const up = await send("Runtime.evaluate",
        { expression: "!!window.__p1Preview", returnByValue: true })
        .then((r) => r.result && r.result.value).catch(() => false);
      if (up) break;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  let last;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error("js: " + JSON.stringify(r.exceptionDetails).slice(0, 300));
      return r.result && r.result.value;
    } catch (e) {
      last = e;
      if (!/Object reference chain|context|Execution context/.test(e.message)) throw e;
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
const apiRaw = async (method, p, body) => {
  const r = await fetch(`${API}${p}`, {
    method, headers: { "Content-Type": "application/json", "X-Atomic-Token": TOKEN },
    body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: (await r.text()).slice(0, 400) };
};
const commit = async (pid, type, payload) => {
  const proj = await api("GET", `/api/projects/${pid}`);
  return api("POST", `/api/projects/${pid}/commands/commit`, {
    command_type: type, payload, scope: "project", origin: "audit",
    expected_revision: proj.revision,
    idempotency_key: `p4-${type}-${Date.now()}-${Math.random()}` });
};
const cmdPreview = (pid, type, payload) =>
  api("POST", `/api/projects/${pid}/commands/preview`,
    { command_type: type, payload, scope: "project" });
const detail = (pid, tid) => api("GET", `/api/projects/${pid}/timelines/${tid}`);
const waitJob = async (pid, jobId) => {
  for (let i = 0; i < 480; i++) {
    const j = (await api("GET", `/api/projects/${pid}/jobs`)).find((x) => x.id === jobId);
    if (j && j.status === "succeeded") return j;
    if (j && (j.status === "failed" || j.status === "cancelled")) return j;
    await sleep(500);
  }
  throw new Error("job timeout");
};
const segList = (pid, tid) =>
  api("GET", `/api/projects/${pid}/timelines/${tid}/preview-segments`);
const waitSeg = async (pid, tid, start, profile, want, tries = 240) => {
  for (let i = 0; i < tries; i++) {
    const rows = (await segList(pid, tid)).segments;
    /* Duplicate rows are by design — an EDL move leaves the old row
     * 'stale' while the new sha's row proceeds; match the wanted
     * status, not the first interval sibling. */
    const row = rows.find((r) => r.start_frame === start
      && r.profile === profile && r.status === want);
    if (row) return row;
    await sleep(500);
  }
  throw new Error(`segment ${start}+ ${profile} never reached ${want}`);
};

/* Governed render through the real preview→commit envelope — the same
 * path the UI helper runs: preview resolves the timeline pin, commit
 * binds it + the EDL sha. */
const renderSeg = async (pid, tid, start, end, profile) => {
  const payload = { timeline_id: tid, start_frame: start,
    end_frame: end, profile };
  const pv = await cmdPreview(pid, "timeline.preview.render", payload);
  const rt = pv.resolved_timeline;
  const r = await commit(pid, "timeline.preview.render", {
    ...payload,
    expected_timeline: rt ? { id: rt.id, revision: rt.revision } : undefined,
    expected_edl_sha: rt ? rt.edl_sha256 : undefined });
  return r.job_id;
};

/* ── index-grid PGM fixtures (same encoding as I12/P-3): bit k of the
 * frame index is a white cell at column k; byte0 y∈[4,22), byte1
 * y∈[28,46), cells 16px in a 128×72 PGM — nearest-neighbor ×10 at
 * encode so cell centers survive the re-encode. ── */
const W = 128, H = 72;
function pgmFrame(idx) {
  const px = Buffer.alloc(W * H, 0);
  const cell = (col, row) => {
    const x0 = col * 16 + 2, y0 = row === 0 ? 4 : 28;
    for (let y = y0; y < y0 + 18; y++)
      for (let x = x0; x < x0 + 12; x++) px[y * W + x] = 255;
  };
  for (let i = 0; i < 8; i++) {
    if ((idx >> i) & 1) cell(i, 0);
    if ((idx >> (i + 8)) & 1) cell(i, 1);
  }
  return Buffer.concat([Buffer.from(`P5\n${W} ${H}\n255\n`), px]);
}
const ffmpeg = (args) => execFileSync(
  `${FFMPEG_BIN}\\ffmpeg.exe`, args, { stdio: "ignore" });
const ffprobe = (mp4) => JSON.parse(execFileSync(
  `${FFMPEG_BIN}\\ffprobe.exe`, ["-v", "error", "-print_format", "json",
    "-show_streams", "-show_format", mp4]).toString());

/* ── page helpers ── */
const PIX_HELPERS = `(() => {
  const cv = window.__p1Preview.canvas();
  const ctx = cv.getContext("2d");
  window.__p4px = (x, y) => [...ctx.getImageData(x, y, 1, 1).data.slice(0, 3)];
  window.__p4idx = (dx = 0, dy = 0) => {
    let lo = 0, hi = 0;
    for (let i = 0; i < 8; i++) {
      if (window.__p4px(i * 160 + 80 + dx, 130 + dy)[0] > 128) lo |= 1 << i;
      if (window.__p4px(i * 160 + 80 + dx, 370 + dy)[0] > 128) hi |= 1 << i;
    }
    return lo | (hi << 8);
  };
  /* magenta marker centroid — stride-2 scan of the canvas for the
   * 80×60 scaled blob (r+b high, g low). */
  window.__p4mark = () => {
    const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
    let sx = 0, sy = 0, n = 0;
    for (let y = 0; y < cv.height; y += 2)
      for (let x = 0; x < cv.width; x += 2) {
        const o = (y * cv.width + x) * 4;
        if (d[o] > 150 && d[o + 2] > 150 && d[o + 1] < 110
            && Math.abs(d[o] - d[o + 2]) < 80) { sx += x; sy += y; n++; }
      }
    return n ? [sx / n, sy / n, n] : null;
  };
  return true; })()`;
const readIdx = async (dx = 0, dy = 0) => { await evalJs(PIX_HELPERS); return evalJs(`window.__p4idx(${dx},${dy})`); };
const mark = async () => { await evalJs(PIX_HELPERS); return evalJs(`window.__p4mark()`); };
const requestAndRead = async (n) => {
  const r = await evalJs(`window.__p1Preview.requestFrame(${n})`);
  return { ret: r, idx: r === null ? null : await readIdx() };
};
/* First-decode warmup can present a pre-seek frame while rVFC verify
 * races — re-request until the painted idx matches (bounded). */
const readStable = async (n, want, tries = 8) => {
  let last = null;
  for (let i = 0; i < tries; i++) {
    last = await requestAndRead(n);
    if (last.idx === want) return last;
    await sleep(700);
  }
  return last;
};
const diagDump = async (label) => {
  const d = await evalJs(`(async () => {
    const P = window.__p1Preview;
    if (!P) return { err: "no hook" };
    const cv = P.canvas(); const c = P.coord();
    return { state: P.state(), fidelity: P.fidelity(),
      canvasWH: cv ? [cv.width, cv.height] : null,
      ops: c ? c.currentOps.map(o => ({ k: o.kind, f: o.frameIdx,
        r: o.reason || null })) : null,
      videos: [...document.querySelectorAll("video")].map(v => ({
        tid: v.dataset.testid, w: v.videoWidth, rs: v.readyState,
        t: +v.currentTime.toFixed(3), err: v.error?.code || null })),
      diags: document.querySelector('[data-testid="preview-diags"]')
        ?.textContent || "" }; })()`).catch((e) => ({ err: String(e) }));
  try {
    const shot = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(`${OUT}\\shot-${label}.png`,
      Buffer.from(shot.data, "base64"));
  } catch { /* */ }
  fs.writeFileSync(`${OUT}\\diag-${label}.json`,
    JSON.stringify(d, null, 2));
  return d;
};
const segEls = () => evalJs(`(() => [...document
  .querySelectorAll('[data-testid^="p4-seg-"]')]
  .map((e) => ({ id: e.dataset.testid.slice(7), w: e.videoWidth || 0,
    t: e.currentTime, paused: e.paused })))()`);
const fid = () => evalJs("window.__p1Preview.fidelity()");
const clickBtn = (text, exact = false) => evalJs(`(() => {
  const b = [...document.querySelectorAll("button,a")]
    .find(e => { const t = e.textContent.trim();
      return ${exact} ? t === ${JSON.stringify(text)} : t.startsWith(${JSON.stringify(text)}); });
  if (b) { b.click(); return true; } return false; })()`);
const setSel = (testid, v) => evalJs(`(() => {
  const sel = document.querySelector('[data-testid="${testid}"]');
  if (!sel) return "no-select";
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLSelectElement.prototype, "value").set;
  setter.call(sel, ${JSON.stringify(v)});
  sel.dispatchEvent(new Event("change", { bubbles: true }));
  return true; })()`);
const setInput = (label, v) => evalJs(`(() => {
  const el = document.querySelector('[aria-label="${label}"]');
  if (!el) return "no-input";
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype, "value").set;
  setter.call(el, ${JSON.stringify(v)});
  el.dispatchEvent(new Event("input", { bubbles: true }));
  return true; })()`);

async function attachWs() {
  for (let i = 0; i < 120; i++) {
    try {
      const targets = await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json());
      const page = targets.find((t) => t.type === "page");
      if (page) {
        ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
        ws.onmessage = (ev) => {
          const m = JSON.parse(ev.data);
          if (m.id && _pend.has(m.id)) {
            const { res, rej, m: meth } = _pend.get(m.id); _pend.delete(m.id);
            m.error ? rej(new Error(`${m.error.message} [${meth}]`)) : res(m.result);
          }
        };
        return;
      }
    } catch { /* not up yet */ }
    await sleep(500);
  }
  throw new Error("no page target on the debug endpoint");
}

async function openTimelineInUi(pname, tlName) {
  await send("Page.reload", { ignoreCache: false });
  await sleep(3000);
  for (let i = 0; i < 30; i++) {
    if (await clickBtn("Projects", true)) break;
    if (await clickBtn("← Projects")) break;
    await sleep(500);
    if (i === 29) throw new Error("Projects nav never clickable");
  }
  await sleep(1200);
  for (let i = 0; i < 40; i++) {
    const found = await evalJs(`(() => {
      const b = [...document.querySelectorAll("button")]
        .find(e => e.textContent.includes(${JSON.stringify(pname)}));
      if (b) { b.click(); return true; } return false; })()`);
    if (found) break;
    await sleep(500);
    if (i === 39) throw new Error(`project ${pname} never listed`);
  }
  await sleep(1500);
  for (let i = 0; i < 20; i++) {
    if (await clickBtn("Professional", true)) break;
    await sleep(400);
    if (i === 19) throw new Error("Professional tab never found");
  }
  await sleep(1500);
  for (let i = 0; i < 40; i++) {
    const found = await evalJs(`(() => {
      const b = [...document.querySelectorAll("button")]
        .find(e => e.textContent.trim().startsWith(${JSON.stringify(tlName)}));
      if (b) { b.click(); return true; } return false; })()`);
    if (found) break;
    await sleep(400);
    if (i === 39) throw new Error(`timeline ${tlName} never listed`);
  }
  await sleep(1200);
  for (let i = 0; i < 60; i++) {
    const up = await evalJs("!!(window.__p1Preview && window.__p1Preview.coord())");
    if (up) return;
    await sleep(500);
    if (i === 59) throw new Error("__p1Preview hook never mounted");
  }
}

/* ── runtime management: vite dev + the debug exe with env overrides ── */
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
/* Each launch binds a fresh sidecar port — re-discover it in-page after
 * every (re)launch so api() never targets a dead port. */
async function discoverBackend() {
  for (let i = 0; i < 90; i++) {
    try {
      const info = await evalJs(`(async () => {
        const { getBackendInfo } = await import("/src/api/client.ts");
        return await getBackendInfo(); })()`);
      if (info && info.baseUrl) { API = info.baseUrl; TOKEN = info.token; return; }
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
    { cwd: DESKTOP, detached: true,
      stdio: ["ignore", log, log] });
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

async function main() {
  const report = { run: RUN, checks: [], runtime: {}, objectives: {} };
  const chk = (name, cond, extra = "") => {
    report.checks.push([name, !!cond, String(extra).slice(0, 300)]);
    ok(`${name}: ${cond ? "OK" : "FAIL"} ${String(extra).slice(0, 200)}`);
    if (!cond) report.failed = (report.failed || 0) + 1;
  };
  const obj = (n, m) => { report.objectives[n] = m; };

  /* ---------- 0. runtime ---------- */
  step("0) runtime — vite dev :1420 + WebView2 debug exe + sidecar");
  killApp(); await sleep(2000);
  await launchVite();
  ok("vite dev serving :1420");
  await launchApp();
  await attachWs();
  await send("Page.enable");
  await discoverBackend();
  const health = await api("GET", "/health");
  ok(`backend ${health.version || "?"} @ ${API} — worktree sidecar`);
  report.runtime = { api: API, ffmpeg_bin: FFMPEG_BIN, exe: EXE,
    data_dir: DATA_DIR,
    ffmpeg_version: execFileSync(`${FFMPEG_BIN}\\ffmpeg.exe`,
      ["-version"]).toString().split("\n")[0].slice(0, 160) };

  /* ---------- 1. fixtures ---------- */
  step("1) fixtures — counter grid 1280×720@24 + magenta marker + tone");
  const MD = `${OUT}\\media`; fs.mkdirSync(MD, { recursive: true });
  const dir = `${MD}\\c24`; fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 120; i++) {
    fs.writeFileSync(`${dir}\\f${String(i).padStart(4, "0")}.pgm`, pgmFrame(i));
  }
  const v24 = `${MD}\\c24.mp4`;
  ffmpeg(["-y", "-framerate", "24", "-i", `${dir}\\f%04d.pgm`,
    "-vf", "scale=1280:720:flags=neighbor",
    "-c:v", "libopenh264", "-b:v", "4M", "-pix_fmt", "yuv420p", v24]);
  const vMark = `${MD}\\mark.mp4`;
  ffmpeg(["-y", "-v", "error", "-f", "lavfi", "-i",
    "color=c=magenta:s=40x30:r=24:d=6",
    "-c:v", "libopenh264", "-pix_fmt", "yuv420p", vMark]);
  const tone = `${MD}\\tone440.wav`;
  ffmpeg(["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=6",
    "-ar", "48000", "-ac", "2", tone]);
  const pr = ffprobe(v24);
  const vs = pr.streams.find((s) => s.codec_type === "video");
  ok(`counter24: ${vs.codec_name} ${vs.width}x${vs.height} ${vs.nb_frames}f ${vs.r_frame_rate}`);

  /* ---------- 2. project + timeline ---------- */
  step("2) project + imports + 24fps timeline (counter + path marker + tone)");
  const p = await api("POST", "/api/projects", { name: `P4-${Date.now()}` });
  const importOne = async (f, kind) => {
    const ra = await commit(p.id, "asset.import",
      { source_path: path.resolve(f), kind });
    await waitJob(p.id, ra.job_id);
  };
  await importOne(v24, "video");
  await importOne(vMark, "video");
  await importOne(tone, "audio");
  const assets = (await api("GET", `/api/projects/${p.id}/assets?limit=50`)).items;
  const a24 = assets.find((a) => a.name.includes("c24"));
  const aMk = assets.find((a) => a.name.includes("mark"));
  const aWav = assets.find((a) => a.name.includes("tone440"));

  await commit(p.id, "timeline.create", { name: "P4TL", fps_num: 24, fps_den: 1 });
  const tl = (await api("GET", `/api/projects/${p.id}/timelines`))
    .find((t) => t.name === "P4TL");
  let d = await detail(p.id, tl.id);
  await commit(p.id, "timeline.track.add",
    { timeline_id: tl.id, kind: "audio", name: "A1" });
  d = await detail(p.id, tl.id);
  const v1 = d.tracks.find((t) => t.kind === "video");
  const a1 = d.tracks.find((t) => t.kind === "audio");
  const pin = () => ({ expected_timeline: { id: tl.id, revision: d.revision } });
  const place = async (track, asset, start) => {
    d = await detail(p.id, tl.id);
    const before = new Set(d.clips.map((x) => x.id));
    await commit(p.id, "timeline.clip.place", {
      timeline_id: tl.id, track_id: track.id, asset_id: asset.id,
      start_frames: start, ...pin() });
    d = await detail(p.id, tl.id);
    return d.clips.find((x) => !before.has(x.id));
  };
  // counter: whole-program base — tl frame n paints src idx n.
  const cMain = await place(v1, a24, 0);
  await commit(p.id, "timeline.clip.trim", {
    timeline_id: tl.id, clip_id: cMain.id, in_frame: 0, out_frame: 120,
    ...pin() });
  // marker on V2 [0,30): scale 2 → 80×60 at authored (0,180) = center
  // (640,540); bound to a linear path (−300,0)→(300,0) → engine
  // centroid (340+600·u, 540), u = tl/29 — interactive never moves it.
  await commit(p.id, "timeline.track.add",
    { timeline_id: tl.id, kind: "video", name: "V2" });
  d = await detail(p.id, tl.id);
  const v2 = d.tracks.find((t) => t.kind === "video" && t.id !== v1.id);
  const cMark = await place(v2, aMk, 0);
  await commit(p.id, "timeline.clip.trim", {
    timeline_id: tl.id, clip_id: cMark.id, in_frame: 0, out_frame: 30,
    ...pin() });
  d = await detail(p.id, tl.id);
  const animSet = async (param, frame, value, interp) => {
    await commit(p.id, "timeline.anim.set", {
      timeline_id: tl.id, clip_id: cMark.id, param, frame, value,
      interp, ...pin() });
    d = await detail(p.id, tl.id);
  };
  await animSet("scale_x", 0, 2.0, "hold");
  await animSet("scale_y", 0, 2.0, "hold");
  await animSet("pos_x", 0, 0, "hold");
  await animSet("pos_y", 0, 180, "hold");
  await commit(p.id, "spatial.path.create", {
    name: "SLIDE", geometry: { version: 1, closed: false,
      nodes: [{ id: "a", x: -300.0, y: 0.0 },
              { id: "b", x: 300.0, y: 0.0 }],
      segments: [{ id: "s", kind: "linear" }] } });
  const paths = await api("GET", `/api/projects/${p.id}/spatial-paths`);
  const pathId = (paths.items || paths).find((x) => x.name === "SLIDE").id;
  await commit(p.id, "timeline.spatial.bind", {
    timeline_id: tl.id, clip_id: cMark.id, path_id: pathId });
  await commit(p.id, "timeline.spatial.update", {
    timeline_id: tl.id, clip_id: cMark.id, operations: [
      { op: "spatial.enable", clip_id: cMark.id, enabled: true },
      { op: "progress.set", clip_id: cMark.id, frame: 0, value: 0.0 },
      { op: "progress.set", clip_id: cMark.id, frame: 29, value: 1.0 }] });
  await place(a1, aWav, 0);
  d = await detail(p.id, tl.id);
  ok(`timeline r${d.revision}: ${d.clips.length} clips — counter[0,120) marker-path[0,30) tone`);

  /* ---------- 3. UI baseline — interactive composite ---------- */
  step("3) UI baseline — interactive composite paints decoded frames");
  await openTimelineInUi(p.name, "P4TL");
  for (let i = 0; i < 90; i++) {
    const s = await evalJs("window.__p1Preview.state()");
    if (s && s !== "loading" && s !== "idle") break;
    await sleep(500);
  }
  await diagDump("baseline");
  // The marker clip carries an enabled spatial binding — interactive
  // mode paints its honest placeholder (spatial motion is engine-only;
  // never a faked pre-spatial frame). The placeholder covers the
  // canvas's centre, so idx probes are read on marker-free frames.
  let r = await readStable(40, 40);
  chk("INTERACTIVE: frame 40 → src idx 40 (in=0)",
    r.ret === 40 && r.idx === 40,
    `ret=${r.ret} idx=${r.idx}`);
  const opsAt20 = await evalJs(`(async () => {
    await window.__p1Preview.requestFrame(20);
    return window.__p1Preview.coord().currentOps
      .map((o) => o.kind); })()`);
  chk("spatial-bound marker is an honest placeholder in interactive "
    + "mode — refused op, never a faked static frame",
    Array.isArray(opsAt20) && opsAt20.includes("refused")
      && opsAt20.includes("clip"), JSON.stringify(opsAt20));
  let mk = await mark();
  chk("no magenta leaks through the refused placeholder "
    + "(interactive never substitutes the pre-spatial frame)",
    mk === null, `marker=${mk ? mk.join(",") : "none"}`);
  obj("baseline", { idx: r.idx, ops20: opsAt20 });

  /* ---------- obj13 + obj9(a): refusal + honest uncovered ---------- */
  step("4) explicit refusal + honest uncovered state");
  const ref1 = await apiRaw("POST",
    `/api/projects/${p.id}/commands/preview`, {
      command_type: "timeline.preview.render", scope: "project",
      payload: { timeline_id: tl.id, start_frame: 0, end_frame: 999 } });
  chk("out-of-program interval refused at preview (never approved)",
    ref1.status === 422, `${ref1.status} ${ref1.body.slice(0, 120)}`);
  const ref2 = await apiRaw("POST",
    `/api/projects/${p.id}/commands/preview`, {
      command_type: "timeline.preview.render", scope: "project",
      payload: { timeline_id: tl.id, start_frame: 0,
        end_frame: 2000 } });
  chk("over-budget interval refused (>512-frame bound)",
    ref2.status === 422, `${ref2.status} ${ref2.body.slice(0, 120)}`);
  obj("13 refusal", { oob: ref1.status, overbound: ref2.status });

  await evalJs(`document.querySelector('[data-testid="rendered-mode-toggle"]').click()`);
  await sleep(1200);
  let stTxt = await evalJs(`document.querySelector('[data-testid="segment-status"]')?.textContent || ""`);
  chk("rendered mode ON with zero coverage → honest 'uncovered' "
    + "(no substitution, no fake coverage)",
    /uncovered/i.test(stTxt), `status="${stTxt}"`);
  r = await readStable(40, 40);
  chk("uncovered frame still paints via the interactive path",
    r.idx === 40, `idx=${r.idx}`);
  obj("9 honesty-uncovered", { status: stTxt });

  /* ---------- obj1+2: governed render → ready segment ---------- */
  step("5) governed preview request — API render [10,60)@p720 + UI render [60,120)");
  let jid = await renderSeg(p.id, tl.id, 10, 60, "p720");
  chk("api render previews + commits a preview-lane job",
    !!jid, `job=${jid}`);
  const jA = await waitJob(p.id, jid);
  chk("render job succeeded", jA.status === "succeeded",
    `status=${jA.status}`);
  const rowA = await waitSeg(p.id, tl.id, 10, "p720", "ready");
  chk("segment row ready — contract-bound (p720, [10,60), ready blob)",
    rowA && rowA.status === "ready" && rowA.width === 1280
    && rowA.height === 720 && !!rowA.file_url,
    rowA ? `${rowA.status} ${rowA.width}×${rowA.height}` : "none");
  obj("2 render", { job: jA.status, row: { id: rowA.id.slice(-6),
    frames: `${rowA.start_frame}-${rowA.end_frame}`,
    sha: (rowA.segment_sha256 || "").slice(0, 12) } });

  // UI-driven governed request: playhead → 'render' → preview→commit
  // inside the app's own helper (the click IS the approval). The
  // playhead lives in the app store — set it directly (the transport
  // may not exist yet).
  await evalJs(`(async () => {
    const { useApp } = await import("/src/stores/appStore.ts");
    useApp.getState().setEditFrame(60); return true; })()`);
  await sleep(600);
  await evalJs(`document.querySelector('[data-testid="render-segment"]').click()`);
  const rowB = await waitSeg(p.id, tl.id, 60, "p720", "ready", 480);
  chk("UI 'render' click → governed preview→commit → ready row [60,120)",
    rowB && rowB.status === "ready" && rowB.end_frame === 120,
    rowB ? `${rowB.start_frame}-${rowB.end_frame} ${rowB.status}` : "none");
  obj("1 governed-approval", { via: "UI render button",
    row: rowB ? `${rowB.start_frame}-${rowB.end_frame}` : "none" });
  await evalJs(`window.__p1Preview.coord().refreshSegments()`);

  /* ---------- obj3: verified decoded presentation ---------- */
  step("6) rendered mode — verified decoded cinematic frames");
  r = await readStable(20, 20);
  let els = await segEls();
  chk("frame 20 paints through a p4-seg <video> element (real decode)",
    r.ret === 20 && els.length > 0 && els[0].w === 1280,
    `ret=${r.ret} els=${JSON.stringify(els)}`);
  /* The engine composites the marker at scale×fit (~full-canvas box)
   * over the counter for its [0,30) span — the identity check reads a
   * marker-free frame inside the same segment. */
  r = await readStable(45, 45);
  chk("canvas idx 45 — decoded frame identity inside the segment "
    + "(segment-local mapping, marker-free span)",
    r.idx === 45, `idx=${r.idx}`);
  const f45 = await fid();
  chk("fidelity labels the engine-qualified path (rVFC-verified)",
    f45 === "rendered segment — engine-qualified", `fidelity="${f45}"`);
  /* Marker motion on screen: the engine evaluates the authored path —
   * the magenta bbox sweeps right as the playhead advances (measured
   * on decoded segment frames: left edge 0→96→280 across tl10→29). */
  await evalJs(`window.__p1Preview.requestFrame(20)`);
  const mk20 = await mark();
  await evalJs(`window.__p1Preview.requestFrame(28)`);
  const mk28 = await mark();
  chk("marker follows the authored path — engine-evaluated motion on "
    + "screen (interactive held the static placeholder)",
    mk20 && mk28 && mk28[0] - mk20[0] > 40,
    `centroid x: 20→${mk20 ? mk20[0].toFixed(0) : "none"} `
      + `28→${mk28 ? mk28[0].toFixed(0) : "none"}`);
  obj("3 verified-presentation", { idx: r.idx, fidelity: f45,
    marker: { at20: mk20, at28: mk28 } });

  /* ---------- obj4: seek + frame step ---------- */
  step("7) playhead seeking + frame stepping inside the segment");
  // materialize the transport (created lazily on first transport use)
  if (!(await evalJs("!!window.__p1Preview.transport()"))) {
    await evalJs(`document.querySelector('[aria-label="Next frame"]').click()`);
    await sleep(500);
  }
  await evalJs(`window.__p1Preview.transport().seek(45)`);
  await sleep(900);
  chk("seek(45) → decoded idx 45 (segment-local mapping)",
    (await readIdx()) === 45, `idx=${await readIdx()}`);
  await evalJs(`document.querySelector('[aria-label="Next frame"]').click()`);
  await sleep(700);
  chk("step +1 lands exact idx 46",
    (await readIdx()) === 46, `idx=${await readIdx()}`);
  obj("4 seek-step", true);

  /* ---------- obj5: playback across the segment boundary ---------- */
  step("8) playback across the [10,60)→[60,120) segment boundary");
  await evalJs(`window.__p1Preview.transport().seek(55)`);
  await sleep(700);
  await evalJs(`document.querySelector('[aria-label="Play preview"]').click()`);
  await sleep(900);
  /* If the UI click didn't start playback, invoke play() directly and
   * record the promise's fate — separates a dead click path from a
   * wedged await inside the transport. */
  const playDiag = await evalJs(`(() => { const h = window.__p1Preview;
    const b = document.querySelector('[aria-label="Play preview"]');
    return { ts: h.transport().state,
      btn: b ? (b.disabled ? "disabled" : "enabled") : "missing" }; })()`);
  if (playDiag.ts !== "playing") {
    playDiag.direct = await evalJs(`Promise.race([
      window.__p1Preview.transport().play(55)
        .then(() => "resolved").catch((e) => "ERR:" + (e && e.message || e)),
      new Promise((r) => setTimeout(() => r("PENDING-12s"), 12000))])`);
  }
  /* The audio clock can start lazily on this host — the contract under
   * test is the covering-element SWAP at the boundary, not throughput:
   * poll for the crossing instead of a fixed wall-clock sleep. */
  let playing = null;
  for (let i = 0; i < 80; i++) {
    await sleep(500);
    playing = await evalJs(`(() => ({
      ts: window.__p1Preview.transport().state,
      frame: window.__p1Preview.transport().frame(),
      eng: window.__p1Preview.engine() ? window.__p1Preview.engine().state : null }))()`);
    if (playing.ts !== "playing" || playing.frame > 62) break;
  }
  const elsNow = await segEls();
  const playingEl = elsNow.find((e) => !e.paused);
  chk("playback advanced past the boundary — second segment serving",
    playing.ts === "playing" && playing.frame > 60,
    `frame=${playing.frame} ts=${playing.ts} diag=${JSON.stringify(playDiag)}`);
  chk("the serving element swapped to the covering segment row",
    !!playingEl && playingEl.id === rowB.id.slice(-6),
    `el=${JSON.stringify(elsNow)}`);
  /* A covering-element swap holds the last painted frame while the
   * new element fetches metadata — let the decode land, then compare
   * idx against the playhead frame sampled in the same instant. */
  let idxPlay = 0, frAtRead = playing.frame;
  for (let i = 0; i < 12; i++) {
    frAtRead = await evalJs("window.__p1Preview.transport().frame()");
    idxPlay = await readIdx();
    if (idxPlay > 0) break;
    await sleep(400);
  }
  chk("decoded idx tracks the playhead across the boundary "
    + "(segment-local mapping)", Math.abs(idxPlay - frAtRead) <= 3,
    `idx=${idxPlay} frame=${frAtRead}`);
  chk("audio clock authority unchanged (original-source engine)",
    playing.eng === "playing", `eng=${playing.eng}`);
  obj("5 boundary-playback", { frame: playing.frame,
    serving: playingEl ? playingEl.id : null, audio: playing.eng });
  await evalJs(`document.querySelector('[aria-label="Pause preview"]')?.click()`);
  await sleep(400);

  /* ---------- obj6: quality-profile selection ---------- */
  step("9) quality profile — p540 scope honesty + decode dims");
  await setSel("segment-profile", "p540");
  await sleep(1000);
  stTxt = await evalJs(`document.querySelector('[data-testid="segment-status"]')?.textContent || ""`);
  chk("p540 selected with no p540 coverage → honest 'uncovered' "
    + "(a p720 segment never substitutes)", /uncovered/i.test(stTxt),
    `status="${stTxt}"`);
  jid = await renderSeg(p.id, tl.id, 10, 60, "p540");
  await waitJob(p.id, jid);
  const rowC = await waitSeg(p.id, tl.id, 10, "p540", "ready");
  await evalJs(`window.__p1Preview.coord().refreshSegments()`);
  await sleep(300);
  r = await readStable(45, 45);
  els = await segEls();
  chk("p540 segment serves a 960-wide decode (profile dims real)",
    r.idx === 45 && els.some((e) => e.id === rowC.id.slice(-6)
      && e.w === 960),
    `idx=${r.idx} els=${JSON.stringify(els)}`);
  obj("6 profile-select", { p540: rowC.id.slice(-6), width: 960 });
  await setSel("segment-profile", "p720");
  await sleep(800);
  r = await readStable(45, 45);
  els = await segEls();
  chk("re-select p720 → the 1280-wide segment serves again",
    r.idx === 45 && els.some((e) => e.id === rowA.id.slice(-6)
      && e.w === 1280), `idx=${r.idx} els=${JSON.stringify(els)}`);

  /* ---------- obj7: cache hit + reuse ---------- */
  step("10) cache — identical request reuses the row + CAS blob");
  const rowsBefore = (await segList(p.id, tl.id)).segments
    .filter((x) => x.start_frame === 10 && x.profile === "p720");
  jid = await renderSeg(p.id, tl.id, 10, 60, "p720");
  const jDup = await waitJob(p.id, jid);
  const rowsAfter = (await segList(p.id, tl.id)).segments
    .filter((x) => x.start_frame === 10 && x.profile === "p720");
  chk("identical request → ONE lifecycle row (fingerprint upsert, no "
    + "duplicate)", jDup.status === "succeeded" && rowsAfter.length === 1
    && rowsAfter[0].id === rowsBefore[0].id,
    `rows=${rowsAfter.length} sha=${(rowsAfter[0].segment_sha256 || "").slice(0, 12)}`);
  chk("re-render landed byte-identical media (CAS dedup — same sha)",
    rowsAfter[0].segment_sha256 === rowsBefore[0].segment_sha256,
    `${(rowsBefore[0].segment_sha256 || "").slice(0, 16)}`);
  r = await readStable(45, 45);
  chk("covered frame re-serves from cache (pooled element, exact idx)",
    r.ret === 45 && r.idx === 45, `idx=${r.idx}`);
  obj("7 cache", { rows: rowsAfter.length,
    sha: (rowsAfter[0].segment_sha256 || "").slice(0, 16) });

  /* ---------- obj8+9: edit invalidation + stale honesty ---------- */
  step("11) timeline edit → whole-EDL invalidation + honest stale");
  await commit(p.id, "timeline.clip.trim", {
    timeline_id: tl.id, clip_id: cMark.id, in_frame: 0, out_frame: 25,
    ...pin() });
  d = await detail(p.id, tl.id);
  const staleList = await segList(p.id, tl.id);
  const staleRows = staleList.segments.filter(
    (x) => x.profile === "p720");
  chk("both p720 rows now report 'stale' (EDL sha diverged)",
    staleRows.length >= 2
      && staleRows.every((x) => x.status === "stale"
        && x.file_url === null),
    JSON.stringify(staleRows.map((x) =>
      `${x.start_frame}:${x.status}`)));
  const staleFile = await apiRaw("GET",
    `/api/projects/${p.id}/timelines/${tl.id}`
    + `/preview-segments/${rowA.id}/file`);
  chk("stale segment file refuses 409 — never serves derived media "
    + "from an old EDL", staleFile.status === 409,
    `${staleFile.status}`);
  /* The app is the sole writer — an external commit refreshes the row
   * cache on the coordinator's own refresh path (the user-level
   * equivalent is the timeline re-open verified right after). */
  await evalJs(`window.__p1Preview.coord().refreshSegments()`);
  await sleep(300);
  r = await readStable(40, 40);
  const f40b = await fid();
  mk = await mark();
  chk("stale coverage is NOT served — the coordinator drops the stale "
    + "row and the interactive path paints honestly",
    r.idx === 40 && /interactive/.test(f40b) && mk === null,
    `idx=${r.idx} fidelity="${f40b}" marker=${mk ? mk.join(",") : "none"}`);
  obj("8 invalidation", { stale: staleRows.map((x) => x.status) });
  obj("9 stale-honesty", { file: staleFile.status, fidelity: f40b });

  /* ---------- obj10: cancellation + obsolete request ---------- */
  step("12) cancellation + obsolete-request honesty");
  jid = await renderSeg(p.id, tl.id, 0, 10, "p1080");
  await sleep(300);
  const cancelRes = await apiRaw("POST", `/api/jobs/${jid}/cancel`);
  const jC = await waitJob(p.id, jid);
  const rowC2 = (await segList(p.id, tl.id)).segments
    .find((x) => x.start_frame === 0 && x.profile === "p1080");
  const cancelled = jC.status === "cancelled"
    || (rowC2 && rowC2.status !== "ready");
  chk("cancelled render never serves — job + row honest terminal",
    cancelled && (!rowC2 || rowC2.status !== "ready"),
    `job=${jC.status} row=${rowC2 ? rowC2.status : "none"} `
    + `cancel=${cancelRes.status}`);
  obj("10a cancel", { job: jC.status, row: rowC2 ? rowC2.status : null });

  // obsolete request: render in-flight while the timeline mutates —
  // the result can never serve as 'ready' under the moved EDL.
  jid = await renderSeg(p.id, tl.id, 30, 50, "p720");
  await commit(p.id, "timeline.clip.trim", {
    timeline_id: tl.id, clip_id: cMark.id, in_frame: 0, out_frame: 27,
    ...pin() });
  const jO = await waitJob(p.id, jid);
  await sleep(1500);
  const rowO = (await segList(p.id, tl.id)).segments
    .find((x) => x.start_frame === 30 && x.profile === "p720");
  chk("render committed under a moved EDL lands non-ready — obsolete "
    + "work is never served", !rowO || rowO.status !== "ready",
    `job=${jO.status} row=${rowO ? rowO.status : "none"}`);
  obj("10b obsolete", { job: jO.status, row: rowO ? rowO.status : null });

  // re-render coverage bound to the CURRENT EDL for the remaining checks
  jid = await renderSeg(p.id, tl.id, 10, 60, "p720");
  await waitJob(p.id, jid);
  jid = await renderSeg(p.id, tl.id, 60, 120, "p720");
  await waitJob(p.id, jid);
  const rowA2 = await waitSeg(p.id, tl.id, 10, "p720", "ready");
  await waitSeg(p.id, tl.id, 60, "p720", "ready");
  await evalJs(`window.__p1Preview.coord().refreshSegments()`);
  ok("fresh p720 coverage re-rendered on the current EDL");

  /* ---------- obj11: assistant defaults + prompt override ---------- */
  step("13) assistant — contextual preview request, defaults + override");
  await evalJs(`(async () => {
    const { useApp } = await import("/src/stores/appStore.ts");
    useApp.getState().setEditFrame(0); return true; })()`);
  await sleep(600);
  await evalJs(`document.querySelector('[data-testid="assistant-collapsed"]').click()`);
  await sleep(1000);
  await setInput("Assistant prompt", "render preview next 1 seconds");
  await clickBtn("Interpret", true);
  await sleep(800);
  let lbl = await evalJs(`document.querySelector('[data-testid="assistant-preview-label"]')?.textContent || ""`);
  chk("assistant default plan: playhead interval + recommended quality",
    /frames 0–24 at p720/.test(lbl), `label="${lbl}"`);
  await evalJs(`document.querySelector('[data-testid="assistant-preview-preview-btn"]').click()`);
  await sleep(1200);
  await evalJs(`document.querySelector('[data-testid="assistant-preview-apply"]').click()`);
  const rowAst1 = await waitSeg(p.id, tl.id, 0, "p720", "ready");
  chk("assistant Apply → governed job → ready row [0,24) p720",
    rowAst1 && rowAst1.status === "ready" && rowAst1.end_frame === 24,
    rowAst1 ? `${rowAst1.start_frame}-${rowAst1.end_frame}` : "none");

  await setInput("Assistant prompt",
    "render preview fast quality from frame 80 to frame 110");
  await clickBtn("Interpret", true);
  await sleep(800);
  lbl = await evalJs(`document.querySelector('[data-testid="assistant-preview-label"]')?.textContent || ""`);
  chk("assistant override plan: explicit range + Fast 540p quality",
    /frames 80–110 at p540/.test(lbl), `label="${lbl}"`);
  await evalJs(`document.querySelector('[data-testid="assistant-preview-preview-btn"]').click()`);
  await sleep(1200);
  await evalJs(`document.querySelector('[data-testid="assistant-preview-apply"]').click()`);
  const rowAst2 = await waitSeg(p.id, tl.id, 80, "p540", "ready");
  chk("override applies — ready row [80,110) at p540",
    rowAst2 && rowAst2.status === "ready" && rowAst2.end_frame === 110,
    rowAst2 ? `${rowAst2.start_frame}-${rowAst2.end_frame} ${rowAst2.profile}` : "none");
  obj("11 assistant", { default: "0-24 p720", override: "80-110 p540" });
  await evalJs(`window.__p1Preview.coord().refreshSegments()`);

  /* ---------- obj12: isolation ---------- */
  step("14) project + timeline isolation");
  await commit(p.id, "timeline.create", { name: "P4TL2", fps_num: 24, fps_den: 1 });
  const tl2 = (await api("GET", `/api/projects/${p.id}/timelines`))
    .find((t) => t.name === "P4TL2");
  const iso2 = await segList(p.id, tl2.id);
  chk("second timeline sees zero segments (rows are timeline-scoped)",
    iso2.segments.length === 0, `${iso2.segments.length} rows`);
  const pB = await api("POST", "/api/projects", { name: `P4-iso-${Date.now()}` });
  const xFile = await apiRaw("GET",
    `/api/projects/${pB.id}/timelines/${tl.id}`
    + `/preview-segments/${rowA2.id}/file`);
  chk("segment blob unreachable from another project (404)",
    xFile.status === 404, `${xFile.status}`);
  const xList = await apiRaw("GET",
    `/api/projects/${pB.id}/timelines/${tl.id}/preview-segments`);
  chk("segment list unreachable across projects",
    xList.status === 404 || xList.status === 400, `${xList.status}`);
  obj("12 isolation", { timeline2: iso2.segments.length,
    crossProjectFile: xFile.status, crossProjectList: xList.status });

  /* ---------- obj14: restart / cache recovery ---------- */
  step("15) restart — same data dir → cached segments recover + serve");
  killPid(appProc && appProc.pid); appProc = null;
  await sleep(3500);
  await launchApp();
  await attachWs();
  await send("Page.enable");
  await discoverBackend();
  const readyBefore = (await segList(p.id, tl.id)).segments
    .filter((x) => x.status === "ready").length;
  chk("segment rows survive the restart (ready after boot reconcile)",
    readyBefore >= 4, `${readyBefore} ready rows`);
  const fileOk = await apiRaw("GET",
    `/api/projects/${p.id}/timelines/${tl.id}`
    + `/preview-segments/${rowA2.id}/file`);
  chk("cached blob serves video/mp4 after restart",
    fileOk.status === 200, `${fileOk.status}`);
  await openTimelineInUi(p.name, "P4TL");
  for (let i = 0; i < 90; i++) {
    const s = await evalJs("window.__p1Preview.state()");
    if (s && s !== "loading" && s !== "idle") break;
    await sleep(500);
  }
  await evalJs(`document.querySelector('[data-testid="rendered-mode-toggle"]').click()`);
  await sleep(1200);
  r = await readStable(45, 45);
  els = await segEls();
  chk("post-restart: rendered segment decodes + paints idx 45 again",
    r.idx === 45 && els.length > 0, `idx=${r.idx} els=${els.length}`);
  await evalJs(`window.__p1Preview.requestFrame(20)`);
  mk = await mark();
  chk("post-restart: engine-rendered marker present on the authored "
    + "path (interactive never painted it)", mk !== null,
    mk ? `centroid=(${mk[0].toFixed(0)},${mk[1].toFixed(0)})` : "none");
  obj("14 restart", { readyRows: readyBefore, file: fileOk.status,
    idx: r.idx });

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
  try { fs.writeFileSync(`${OUT}\\report.json`, JSON.stringify(report, null, 2)); } catch { /* */ }
  killPid(appProc && appProc.pid); killPid(viteProc && viteProc.pid);
  process.exit(1);
});
