// P-4 diagnostic probe — same launch recipe as cdp-p4-acceptance but
// stops after attach + dumps coordinator internals.
const fs = require("fs");
const path = require("path");
const { execFileSync, spawn } = require("child_process");

const PORT = "9227";
const OUT = `docs/p4-evidence/diag-${Date.now()}`;
const FFMPEG_BIN = path.resolve("../AtomicAIStudio/backend/vendor/ffmpeg/bin");
const EXE = path.resolve(
  "../AtomicAIStudio/apps/desktop/src-tauri/target/debug/atomic-dream-engine.exe");
const WORKTREE = path.resolve(__dirname, "..");
const BACKEND = path.join(WORKTREE, "backend");
const DESKTOP = path.join(WORKTREE, "apps", "desktop");
const PY = path.resolve("../AtomicAIStudio/backend/.venv/Scripts/python.exe");
const DATA_DIR = path.join(process.env.TEMP || "C:/Temp", `atomic-p4-diag-${Date.now()}`);
let API = "http://127.0.0.1:8788", TOKEN = "dev";
fs.mkdirSync(OUT, { recursive: true });

let _id = 0; const _pend = new Map(); let ws;
const send = (m, pr = {}) => new Promise((res, rej) => {
  const i = ++_id; _pend.set(i, { res, rej, m });
  ws.send(JSON.stringify({ id: i, method: m, params: pr }));
  setTimeout(() => { if (_pend.has(i)) { _pend.get(i).rej(new Error("timeout " + m)); _pend.delete(i); } }, 60000);
});
const evalJs = async (expr) => {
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
const commit = async (pid, type, payload) => {
  const proj = await api("GET", `/api/projects/${pid}`);
  return api("POST", `/api/projects/${pid}/commands/commit`, {
    command_type: type, payload, scope: "project", origin: "audit",
    expected_revision: proj.revision,
    idempotency_key: `p4d-${type}-${Date.now()}-${Math.random()}` });
};
const detail = (pid, tid) => api("GET", `/api/projects/${pid}/timelines/${tid}`);
const waitJob = async (pid, jobId) => {
  for (let i = 0; i < 240; i++) {
    const j = (await api("GET", `/api/projects/${pid}/jobs`)).find((x) => x.id === jobId);
    if (j && j.status === "succeeded") return j;
    if (j && j.status === "failed") throw new Error("job failed: " + JSON.stringify(j).slice(0, 300));
    await sleep(500);
  }
  throw new Error("job timeout");
};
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
const ffmpeg = (args) => execFileSync(`${FFMPEG_BIN}\\ffmpeg.exe`, args, { stdio: "ignore" });
const clickBtn = (text, exact = false) => evalJs(`(() => {
  const b = [...document.querySelectorAll("button,a")]
    .find(e => { const t = e.textContent.trim();
      return ${exact} ? t === ${JSON.stringify(text)} : t.startsWith(${JSON.stringify(text)}); });
  if (b) { b.click(); return true; } return false; })()`);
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
    } catch { }
    await sleep(500);
  }
  throw new Error("no page target");
}
async function openTimelineInUi(pname, tlName) {
  await send("Page.reload", { ignoreCache: false });
  await sleep(3000);
  for (let i = 0; i < 30; i++) {
    if (await clickBtn("Projects", true)) break;
    if (await clickBtn("← Projects")) break;
    await sleep(500);
  }
  await sleep(1200);
  for (let i = 0; i < 40; i++) {
    const found = await evalJs(`(() => {
      const b = [...document.querySelectorAll("button")]
        .find(e => e.textContent.includes(${JSON.stringify(pname)}));
      if (b) { b.click(); return true; } return false; })()`);
    if (found) break;
    await sleep(500);
  }
  await sleep(1500);
  for (let i = 0; i < 20; i++) {
    if (await clickBtn("Professional", true)) break;
    await sleep(400);
  }
  await sleep(1500);
  for (let i = 0; i < 40; i++) {
    const found = await evalJs(`(() => {
      const b = [...document.querySelectorAll("button")]
        .find(e => e.textContent.trim().startsWith(${JSON.stringify(tlName)}));
      if (b) { b.click(); return true; } return false; })()`);
    if (found) break;
    await sleep(400);
  }
  await sleep(1200);
}
let viteProc = null, appProc = null;
const killPid = (pid) => {
  if (!pid) return;
  try { execFileSync("taskkill", ["/PID", String(pid), "/F", "/T"], { stdio: "ignore" }); } catch { }
};
const killApp = () => {
  try { execFileSync("taskkill", ["/F", "/IM", "atomic-dream-engine.exe"], { stdio: "ignore" }); } catch { }
};
async function main() {
  killApp(); await sleep(2000);
  const viteJs = path.join(DESKTOP, "node_modules", "vite", "bin", "vite.js");
  const vlog = fs.openSync(`${OUT}\\vite.log`, "w");
  viteProc = spawn(process.execPath, [viteJs, "--port", "1420", "--strictPort"],
    { cwd: DESKTOP, detached: true, stdio: ["ignore", vlog, vlog] });
  viteProc.unref();
  for (let i = 0; i < 90; i++) {
    try { if ((await fetch("http://localhost:1420/")).ok) break; } catch { }
    await sleep(500);
  }
  console.log("vite up");
  appProc = spawn(EXE, [], { detached: true, stdio: "ignore",
    env: { ...process.env,
      ATOMIC_BACKEND_DIR: BACKEND, ATOMIC_PYTHON: PY,
      ATOMIC_DATA_DIR: DATA_DIR, ATOMIC_SIDECAR_TOKEN: `p4d-${Date.now()}`,
      ATOMIC_FFMPEG: `${FFMPEG_BIN}\\ffmpeg.exe`,
      ATOMIC_FFPROBE: `${FFMPEG_BIN}\\ffprobe.exe`,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}` } });
  appProc.unref();
  await attachWs();
  await send("Page.enable");
  for (let i = 0; i < 90; i++) {
    try {
      const info = await evalJs(`(async () => {
        const { getBackendInfo } = await import("/src/api/client.ts");
        return await getBackendInfo(); })()`);
      if (info && info.baseUrl) { API = info.baseUrl; TOKEN = info.token; break; }
    } catch { }
    await sleep(1000);
  }
  console.log(`backend @ ${API}`);

  // fixture + project + timeline — counter clip only (minimal repro)
  const MD = `${OUT}\\media`; fs.mkdirSync(MD, { recursive: true });
  const dir = `${MD}\\c24`; fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 30; i++)
    fs.writeFileSync(`${dir}\\f${String(i).padStart(4, "0")}.pgm`, pgmFrame(i));
  const v24 = `${MD}\\c24.mp4`;
  ffmpeg(["-y", "-framerate", "24", "-i", `${dir}\\f%04d.pgm`,
    "-vf", "scale=1280:720:flags=neighbor",
    "-c:v", "libopenh264", "-b:v", "4M", "-pix_fmt", "yuv420p", v24]);
  const p = await api("POST", "/api/projects", { name: `P4D-${Date.now()}` });
  const ra = await commit(p.id, "asset.import",
    { source_path: path.resolve(v24), kind: "video" });
  await waitJob(p.id, ra.job_id);
  const assets = (await api("GET", `/api/projects/${p.id}/assets?limit=50`)).items;
  const a24 = assets.find((a) => a.name.includes("c24"));
  await commit(p.id, "timeline.create", { name: "P4DTL", fps_num: 24, fps_den: 1 });
  const tl = (await api("GET", `/api/projects/${p.id}/timelines`))
    .find((t) => t.name === "P4DTL");
  let d = await detail(p.id, tl.id);
  const v1 = d.tracks.find((t) => t.kind === "video");
  await commit(p.id, "timeline.clip.place", {
    timeline_id: tl.id, track_id: v1.id, asset_id: a24.id,
    start_frames: 0,
    expected_timeline: { id: tl.id, revision: d.revision } });
  await openTimelineInUi(p.name, "P4DTL");
  for (let i = 0; i < 90; i++) {
    const s = await evalJs("window.__p1Preview ? window.__p1Preview.state() : null");
    if (s && s !== "loading" && s !== "idle") break;
    await sleep(500);
  }
  const dump = await evalJs(`(async () => {
    const P = window.__p1Preview;
    if (!P) return { err: "no hook" };
    const cv = P.canvas();
    const ret = await P.requestFrame(10);
    const ctx = cv ? cv.getContext("2d") : null;
    const px = (x, y) => ctx ? [...ctx.getImageData(x, y, 1, 1).data.slice(0, 3)] : null;
    const c = P.coord();
    return {
      ret, state: P.state(), fidelity: P.fidelity(),
      canvasWH: cv ? [cv.width, cv.height] : null,
      canvasSize: c ? c.canvasSize : null,
      ops: c ? c.currentOps.map(o => ({ kind: o.kind, clipId: o.clipId,
        frameIdx: o.frameIdx, refused: o.reason || null })) : null,
      px_80_130: px(80, 130), px_640_360: px(640, 360),
      videos: [...document.querySelectorAll("video")].map(v => ({
        tid: v.dataset.testid, w: v.videoWidth, rs: v.readyState,
        t: v.currentTime, err: v.error ? v.error.code : null,
        src: (v.src || "").slice(0, 60) })),
      diags: document.querySelector('[data-testid="preview-diags"]')
        ?.textContent || "",
      segStatus: document.querySelector('[data-testid="segment-status"]')
        ?.textContent || null,
      transport: P.transport() ? "exists" : "null",
    }; })()`);
  console.log(JSON.stringify(dump, null, 2));
  const shot = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(`${OUT}\\screen.png`, Buffer.from(shot.data, "base64"));
  fs.writeFileSync(`${OUT}\\dump.json`, JSON.stringify(dump, null, 2));
  console.log(`→ ${OUT}`);
  killPid(appProc && appProc.pid); killPid(viteProc && viteProc.pid);
  process.exit(0);
}
main().catch((e) => {
  console.error("FATAL", e);
  killPid(appProc && appProc.pid); killPid(viteProc && viteProc.pid);
  process.exit(1);
});
