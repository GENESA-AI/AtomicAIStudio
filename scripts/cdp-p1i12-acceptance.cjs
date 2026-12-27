// AVEP-P1-I12 acceptance — interactive video preview, real browser.
// Edge (--remote-debugging-port) + vite dev (:1420) + dev backend
// (:8788, token "dev"). Deterministic fixtures:
//   · counter videos — PGM frame index encoded as an 8×2 luminance
//     bit-grid, h264-encoded; canvas pixel readback recovers the exact
//     presented source frame (decoded-frame identity, not seeked-state)
//   · image marker, 440Hz wav, mjpeg clip (refused-codec placeholder)
// CP1: decoded-frame identity, source offsets, clip boundary, overlay
//      order, canonical transform, refusal, stale-revision rejection.
// CP2: transport play/pause/step/seek/stop, audio clock, drift
//      sampling, supersession, end-of-timeline, fractional fps.
// Usage: node scripts/cdp-p1i12-acceptance.cjs [PORT] [OUT] [FFMPEG_BIN]
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const PORT = process.argv[2] || "9227";
const OUT = process.argv[3] || "docs/p1i12-evidence";
const FFMPEG_BIN = process.argv[4]
  || path.resolve("backend/vendor/ffmpeg/bin");
// Resolved at attach from the live app (Tauri invoke get_backend_info).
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
    idempotency_key: `p1i12-${type}-${Date.now()}-${Math.random()}` });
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

/* ── index-grid PGM frames: bit k of the frame index is a white cell
 *  at column k — byte0 on row y∈[4,22), byte1 on y∈[28,46), cells 16px.
 *  Black/white luma survives h264 chroma subsampling cleanly. ── */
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
  return Buffer.concat([
    Buffer.from(`P5\n${W} ${H}\n255\n`), px]);
}
const ffmpeg = (args) => execFileSync(
  `${FFMPEG_BIN}\\ffmpeg.exe`, args, { stdio: "ignore" });
const ffprobe = (mp4) => JSON.parse(execFileSync(
  `${FFMPEG_BIN}\\ffprobe.exe`, ["-v", "error", "-print_format", "json",
    "-show_streams", "-show_format", mp4]).toString());

async function attachWs() {
  const targets = await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json());
  const page = targets.find((t) => t.type === "page");
  if (!page) throw new Error("no page target on the debug endpoint");
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && _pend.has(m.id)) {
      const { res, rej, m: meth } = _pend.get(m.id); _pend.delete(m.id);
      m.error ? rej(new Error(`${m.error.message} [${meth}]`)) : res(m.result);
    }
  };
}

const PIX_HELPERS = `(() => {
  const cv = window.__p1Preview.canvas();
  const ctx = cv.getContext("2d");
  window.__p1px = (x, y) => [...ctx.getImageData(x, y, 1, 1).data.slice(0, 3)];
  // dx/dy: canvas-space shift of the whole decoded picture by a
  // committed transform — grid cells move with it.
  window.__p1idx = (dx = 0, dy = 0) => {
    let lo = 0, hi = 0;
    for (let i = 0; i < 8; i++) {
      if (window.__p1px(i * 16 + 8 + dx, 13 + dy)[0] > 128) lo |= 1 << i;
      if (window.__p1px(i * 16 + 8 + dx, 37 + dy)[0] > 128) hi |= 1 << i;
    }
    return lo | (hi << 8);
  };
  return true; })()`;
const readIdx = async (dx = 0, dy = 0) => { await evalJs(PIX_HELPERS); return evalJs(`window.__p1idx(${dx},${dy})`); };
const px = async (x, y) => { await evalJs(PIX_HELPERS); return evalJs(`window.__p1px(${x},${y})`); };
const requestAndRead = async (n) => {
  const r = await evalJs(`window.__p1Preview.requestFrame(${n})`);
  return { ret: r, idx: r === null ? null : await readIdx() };
};

const clickBtn = (text, exact = false) => evalJs(`(() => {
  const b = [...document.querySelectorAll("button,a")]
    .find(e => { const t = e.textContent.trim();
      return ${exact} ? t === ${JSON.stringify(text)} : t.startsWith(${JSON.stringify(text)}); });
  if (b) { b.click(); return true; } return false; })()`);

async function openTimelineInUi(pname, tlName) {
  // Real user navigation — DOM clicks only (importing the store module
  // after HMR can yield a second zustand instance detached from React).
  // Reload first: the app's boot-time refreshProjects must see the
  // project created moments ago by this script.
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
  // "Professional" is the label of the timeline workspace tab.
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
}

async function main() {
  const report = { checks: [], cp1: [], cp2: [], drift: null };
  const chk = (name, cond, extra = "") => {
    report.checks.push([name, !!cond, extra]);
    ok(`${name}: ${cond ? "OK" : "FAIL"} ${extra}`);
    if (!cond) report.failed = (report.failed || 0) + 1;
  };

  step("0) attach — WebView2 CDP + sidecar backend");
  await attachWs();
  await send("Page.enable");
  // The app's own backend coordinates (sidecar port + session token).
  const info = await evalJs(`(async () => {
    const { getBackendInfo } = await import("/src/api/client.ts");
    return await getBackendInfo(); })()`);
  API = info.baseUrl; TOKEN = info.token;
  const health = await api("GET", "/health");
  ok(`backend ${health.version || "?"} @ ${API} (app runtime)`);

  /* ---------- 1. fixtures ---------- */
  step("1) fixtures — index-grid counter videos + image + tone + refused codec");
  const MD = `${OUT}\\media`; fs.mkdirSync(MD, { recursive: true });
  const mkCounter = (dir, n, fps) => {
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < n; i++) fs.writeFileSync(`${dir}\\f${String(i).padStart(4, "0")}.pgm`, pgmFrame(i));
    const out = `${dir}.mp4`;
    ffmpeg(["-y", "-framerate", String(fps), "-i", `${dir}\\f%04d.pgm`,
      "-c:v", "libopenh264", "-b:v", "2M", "-pix_fmt", "yuv420p", out]);
    return out;
  };
  const v24 = mkCounter(`${MD}\\c24`, 120, "24");
  const v2997 = mkCounter(`${MD}\\c2997`, 120, "30000/1001");
  const marker = `${MD}\\marker.mp4`;
  ffmpeg(["-y", "-f", "lavfi", "-i",
    "color=c=0x00C080:size=64x36:duration=5:rate=24",
    "-c:v", "libopenh264", "-b:v", "1M", "-pix_fmt", "yuv420p", marker]);
  const tone = `${MD}\\tone440.wav`;
  ffmpeg(["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=12",
    "-ar", "48000", "-ac", "2", tone]);
  const refused = `${MD}\\refused.mov`;
  ffmpeg(["-y", "-framerate", "24", "-i", `${MD}\\c24\\f%04d.pgm`,
    "-frames:v", "30", "-c:v", "mjpeg", "-q:v", "5", refused]);
  const pr = ffprobe(v24);
  const vs = pr.streams.find((s) => s.codec_type === "video");
  ok(`counter24: ${vs.codec_name} ${vs.width}x${vs.height} ${vs.nb_frames}f ${vs.r_frame_rate}`);
  const pr2 = ffprobe(v2997);
  ok(`counter2997: ${pr2.streams[0].r_frame_rate} | refused: mjpeg | green marker mp4 | 440Hz wav`);

  /* ---------- 2. project + timeline ---------- */
  step("2) project + imports + FILM-24 timeline");
  const p = await api("POST", "/api/projects", { name: `P1I12-${Date.now()}` });
  const importOne = async (f, kind) => {
    const ra = await commit(p.id, "asset.import",
      { source_path: path.resolve(f), kind });
    await waitJob(p.id, ra.job_id);
  };
  await importOne(v24, "video");
  await importOne(v2997, "video");
  await importOne(marker, "video");
  await importOne(tone, "audio");
  await importOne(refused, "video");
  const assets = (await api("GET", `/api/projects/${p.id}/assets?limit=50`)).items;
  const find = (s) => assets.find((a) => a.name.includes(s));
  const a24 = find("c24"), a29 = find("c2997"), aPng = find("marker"),
    aWav = find("tone440"), aBad = find("refused");
  ok(`imported 5 assets (${a24.id.slice(0,6)} ${a29.id.slice(0,6)} …)`);

  await commit(p.id, "timeline.create", { name: "P1I12", fps_num: 24, fps_den: 1 });
  const tl = (await api("GET", `/api/projects/${p.id}/timelines`))
    .find((t) => t.name === "P1I12");
  await commit(p.id, "timeline.track.add",
    { timeline_id: tl.id, kind: "video", name: "V2-mark" });
  await commit(p.id, "timeline.track.add",
    { timeline_id: tl.id, kind: "audio", name: "A1-tone" });
  let d = await detail(p.id, tl.id);
  const [v1, v2, a1] = [
    d.tracks.find((t) => t.kind === "video" && t.name !== "V2-mark"),
    d.tracks.find((t) => t.name === "V2-mark"),
    d.tracks.find((t) => t.kind === "audio")];
  const pin = () => ({ expected_timeline: { id: tl.id, revision: d.revision } });
  const place = async (track, asset, start) => {
    const before = new Set(d.clips.map((x) => x.id));
    await commit(p.id, "timeline.clip.place", {
      timeline_id: tl.id, track_id: track.id, asset_id: asset.id,
      start_frames: start, allow_duplicate: true, ...pin() });
    d = await detail(p.id, tl.id);
    return d.clips.find((x) => !before.has(x.id));
  };
  const trim = async (clip, fields) => {
    await commit(p.id, "timeline.clip.trim",
      { timeline_id: tl.id, clip_id: clip.id, ...fields, ...pin() });
    d = await detail(p.id, tl.id);
  };
  // V1 counter24 [0,100): src [10,110)
  const cMain = await place(v1, a24, 0);
  await trim(cMain, { in_frame: 10, out_frame: 110 });
  // V1 counter24 animated [100,130): src [10,40)
  const cAnim = await place(v1, a24, 100);
  await trim(cAnim, { in_frame: 10, out_frame: 40 });
  // V1 counter2997 [130,195): src [20,100) → extent 65
  const cFrac = await place(v1, a29, 130);
  await trim(cFrac, { in_frame: 20, out_frame: 100 });
  // V2 marker video [40,64)
  const cMark = await place(v2, aPng, 40);
  await trim(cMark, { in_frame: 0, out_frame: 24 });
  // V1 refused mjpeg [195,225)
  const cBad = await place(v1, aBad, 195);
  await trim(cBad, { in_frame: 0, out_frame: 30 });
  // A1 tone for the audio clock
  const cAud = await place(a1, aWav, 0);
  // canonical animation on cAnim: pos_x linear 0→32 over cf0..20,
  // pos_y hold 20, opacity hold 1
  const animSet = (param, frame, value, interp) =>
    commit(p.id, "timeline.anim.set", {
      timeline_id: tl.id, clip_id: cAnim.id, param, frame, value,
      interp, ...pin() });
  await animSet("pos_x", 0, 0, "linear");  d = await detail(p.id, tl.id);
  await animSet("pos_x", 20, 32, "linear"); d = await detail(p.id, tl.id);
  await animSet("pos_y", 0, 20, "hold");   d = await detail(p.id, tl.id);
  d = await detail(p.id, tl.id);
  const nClip = d.clips.length;
  const cMarkRow = d.clips.find((x) => x.source_asset_id === aPng.id);
  const occOf = (c) => c.start_frames
    + Math.ceil((c.out_frame - c.in_frame) * tl.fps_num * c.src_fps_den
      / (c.src_fps_num * tl.fps_den));
  const markEnd = cMarkRow ? occOf(cMarkRow) : 64;
  const markProbe = cMarkRow
    ? Math.floor((cMarkRow.start_frames + markEnd) / 2) : 50;
  ok(`timeline r${d.revision}: ${nClip} clips — counter[0,100) anim[100,130) frac[130,195) mark[${cMarkRow?.start_frames},${markEnd}) refused[195,225) tone`);
  report.detail = { revision: d.revision, fps: `${d.fps_num}/${d.fps_den}`, clips: nClip };

  /* ---------- 3. open UI, wait for the player ---------- */
  step("3) UI — open project + P1I12 timeline");
  await openTimelineInUi(p.name, "P1I12");
  for (let i = 0; i < 60; i++) {
    const up = await evalJs("!!(window.__p1Preview && window.__p1Preview.coord())");
    if (up) break;
    await sleep(500);
    if (i === 59) throw new Error("__p1Preview hook never mounted");
  }
  for (let i = 0; i < 90; i++) {
    const s = await evalJs("window.__p1Preview.state()");
    if (s && s !== "loading" && s !== "idle") break;
    await sleep(500);
    if (i === 89) throw new Error("coordinator never left loading");
  }
  const st0 = await evalJs("window.__p1Preview.state()");
  const fid0 = await evalJs("window.__p1Preview.fidelity()");
  ok(`player attached — state=${st0} fidelity=${fid0}`);
  report.attach = { state: st0, fidelity: fid0 };
  chk("attached state is degraded (refused clip present)", st0 === "degraded");
  chk("interactive fidelity label", /interactive — approximate/.test(fid0));

  /* ---------- 4. CP1 — static committed-frame ---------- */
  step("4) CP1 — decoded-frame identity + mapping + transform + refusal");
  const cp1 = (name, cond, extra = "") => {
    report.cp1.push([name, !!cond, extra]);
    chk(`CP1 ${name}`, cond, extra);
  };

  let r = await requestAndRead(20);
  cp1("frame 20 → src idx 30 (in=10+cf20)", r.ret === 20 && r.idx === 30, `idx=${r.idx}`);
  r = await requestAndRead(99);
  cp1("frame 99 (last of clip) → src idx 109", r.idx === 109, `idx=${r.idx}`);
  r = await requestAndRead(0);
  cp1("frame 0 → src idx 10", r.idx === 10, `idx=${r.idx}`);
  // animated transform: cf=5 → pos_x linear(0→32/20)=8, pos_y=20 —
  // the decoded picture is shifted, so the grid is read at +8/+20.
  r = await requestAndRead(105);
  const idx105 = await readIdx(8, 20);
  cp1("animated clip frame 105 decodes src idx 15 at transform-shifted grid",
    r.ret === 105 && idx105 === 15, `idx=${idx105}`);
  // anim clip last frame: cf=29 → pos_x holds 32, pos_y holds 20
  r = await requestAndRead(129);
  const idx129 = await readIdx(32, 20);
  cp1("anim clip boundary cf=29 → src idx 39 at +32/+20", idx129 === 39,
    `idx=${idx129}`);
  // fractional source: cf=10 → 20 + 10·1250/1001 = 32.487… → 32
  r = await requestAndRead(140);
  cp1("30000/1001 in 24fps tl: cf10 → src idx 32", r.idx === 32,
    `idx=${r.idx}`);
  r = await requestAndRead(130);
  cp1("frac boundary cf0 → src idx 20", r.idx === 20, `idx=${r.idx}`);
  // overlay order: marker image on V2 covers counter mid-occupancy
  await evalJs(`window.__p1Preview.requestFrame(${markProbe})`);
  const mpx = await px(60, 55);
  cp1(`top-lane image occludes bottom video at ${markProbe}`,
    mpx[1] > 100 && mpx[1] > mpx[0] + 40, `px=${mpx}`);
  // refused placeholder at 200 (inside refused occupancy [195,225))
  await evalJs(`window.__p1Preview.requestFrame(200)`);
  const ppx = await px(64, 20);
  cp1("refused clip draws the placeholder (not silence)",
    ppx[0] > 20 && ppx[0] < 50 && ppx[2] > 35 && ppx[2] < 70,
    `px=${ppx}`);
  // boundary: n=100 is the anim clip's first frame — cf0 → pos_x=0,
  // pos_y=20, so the grid is read at +0/+20
  r = await requestAndRead(100);
  const idx100 = await readIdx(0, 20);
  cp1("boundary n=100 enters anim clip (idx10)", idx100 === 10, `idx=${idx100}`);
  // supersession — latest request wins
  const sup = await evalJs(`(async () => {
    const h = window.__p1Preview;
    const [a, b, c] = await Promise.all([
      h.requestFrame(8), h.requestFrame(12), h.requestFrame(16)]);
    return [a, b, c]; })()`);
  const supIdx = await readIdx();
  cp1("rapid requests: final lands idx=26 (cf16+in10 — last wins)",
    sup[2] === 16 && supIdx === 26, `ret=${sup} idx=${supIdx}`);
  // stale revision — mutate the bound detail snapshot
  const stale = await evalJs(`(async () => {
    const h = window.__p1Preview;
    const d = h.detail(); const keep = d.revision;
    d.revision = keep + 1;
    const r = await h.requestFrame(5);
    const s = h.state();
    d.revision = keep;
    return [r, s]; })()`);
  cp1("stale revision rejects the request before paint",
    stale[0] === null && stale[1] === "stale", `ret=${stale[0]} state=${stale[1]}`);
  // diagnostics surfaced for the refused clip
  const diags = await evalJs(
    `document.querySelector('[data-testid="preview-diags"]')?.textContent || ""`);
  cp1("refusal diagnostics surfaced in UI", /notice/i.test(diags), diags);
  // fidelity stays unqualified = every decoded frame passed rVFC verify
  const fidAfter = await evalJs("window.__p1Preview.fidelity()");
  cp1("rVFC frame verification active (label never downgraded)",
    fidAfter === "interactive — approximate", `fidelity=${fidAfter}`);

  /* ---------- 5. CP2 — transport ---------- */
  step("5) CP2 — transport: play, clock, drift, pause, step, seek, end");
  const cp2 = (name, cond, extra = "") => {
    report.cp2.push([name, !!cond, extra]);
    chk(`CP2 ${name}`, cond, extra);
  };

  // play from 0 — real clock, real decode
  await evalJs(`document.querySelector('[aria-label="Play preview"]').click()`);
  await sleep(1600);
  const playing = await evalJs(`(() => ({
    ts: window.__p1Preview.transport().state,
    frame: window.__p1Preview.transport().frame(),
    eng: window.__p1Preview.engine() ? window.__p1Preview.engine().state : null,
  }))()`);
  cp2("playback runs — frame advanced", playing.ts === "playing" && playing.frame > 10,
    JSON.stringify(playing));
  cp2("audio clock engaged (engine playing)", playing.eng === "playing",
    `eng=${playing.eng}`);
  // drift sampling — 10 samples × 200ms
  const drift = await evalJs(`(async () => {
    const h = window.__p1Preview;
    const t0 = performance.now(); const rows = [];
    for (let i = 0; i < 10; i++) {
      await new Promise(r => setTimeout(r, 200));
      rows.push({
        wall: (performance.now() - t0) / 1000,
        pos: h.transport().positionS(),
        frame: h.transport().frame(),
        eng: h.engine() && h.engine().state === "playing"
          ? h.engine().positionS() : null });
    }
    return rows; })()`);
  // Rate drift: change in (positionS) per wall-second vs 1:1 — the
  // absolute pos-vs-wall gap is a constant head-start, not drift.
  const rateDrift = drift.map((s, i) => i === 0 ? 0 :
    Math.abs((s.pos - drift[0].pos) - (s.wall - drift[0].wall)));
  const maxRateDrift = Math.max(...rateDrift);
  const rate = (drift[drift.length - 1].pos - drift[0].pos)
    / (drift[drift.length - 1].wall - drift[0].wall);
  const engDrift = drift.filter((s) => s.eng !== null)
    .map((s) => Math.abs(s.pos - s.eng));
  report.drift = {
    workload: "P1I12 timeline — 3 counter clips + marker video + tone, 24fps",
    runtime: "WebView2 (Chromium) — real <video> decode + canvas",
    fps: "24/1", samples: drift.length,
    declaredThresholdS: 0.15,
    maxRateDriftVsWallS: +maxRateDrift.toFixed(4),
    playbackRateVsWall: +rate.toFixed(4),
    maxTransportVsAudioS: engDrift.length
      ? +Math.max(...engDrift).toFixed(4) : null,
    frames: drift.map((s) => s.frame),
  };
  cp2("audio-clock rate drift ≤ 0.15s over ~2s", maxRateDrift < 0.15,
    `max=${maxRateDrift.toFixed(3)}s rate=${rate.toFixed(3)}`);
  if (engDrift.length) {
    cp2("audio-authority drift ≤ 0.10s", Math.max(...engDrift) < 0.10,
      `max=${Math.max(...engDrift).toFixed(3)}s`);
  }
  // pause freezes
  await evalJs(`document.querySelector('[aria-label="Pause preview"]').click()`);
  await sleep(300);
  const f1 = await evalJs("window.__p1Preview.transport().frame()");
  await sleep(800);
  const f2 = await evalJs("window.__p1Preview.transport().frame()");
  cp2("pause freezes the position", f1 === f2, `${f1} → ${f2}`);
  // frame-step exact: seek back to a deterministic spot first
  await evalJs(`window.__p1Preview.transport().seek(0)`);
  await sleep(600);
  for (const [k, expectIdx] of [[1, 11], [2, 12], [3, 13]]) {
    await evalJs(`document.querySelector('[aria-label="Next frame"]').click()`);
    await sleep(500);
    const idx = await readIdx();
    cp2(`step +${k} lands exact src idx ${expectIdx}`, idx === expectIdx,
      `idx=${idx}`);
  }
  await evalJs(`document.querySelector('[aria-label="Previous frame"]').click()`);
  await sleep(500);
  cp2("step -1 lands idx 12", (await readIdx()) === 12);
  // seek + audit
  await evalJs(`window.__p1Preview.transport().seek(30)`);
  await sleep(600);
  const fSeek = await evalJs("window.__p1Preview.transport().frame()");
  cp2("seek(30) lands the playhead", fSeek === 30, `frame=${fSeek}`);
  cp2("seek(30) canvas shows src idx 40", (await readIdx()) === 40);
  // rapid seek supersession through the transport — final lands at 80,
  // outside the marker's [40,64) occupancy so the counter grid reads
  const supT = await evalJs(`(async () => {
    const h = window.__p1Preview;
    await Promise.all([h.transport().seek(40), h.transport().seek(50),
      h.transport().seek(80)]);
    return h.transport().frame(); })()`);
  cp2("rapid seeks: final request wins (frame 80)", supT === 80, `${supT}`);
  cp2("post-supersession canvas shows src idx 90", (await readIdx()) === 90,
    `idx=${await readIdx()}`);
  // stop
  await evalJs(`document.querySelector('[aria-label="Stop preview"]').click()`);
  await sleep(400);
  const stopped = await evalJs("window.__p1Preview.transport().frame()");
  cp2("stop rewinds to 0", stopped === 0, `frame=${stopped}`);
  // end-of-timeline: program end counts all lanes incl. the 12s tone
  // (288 frames) — play from near the tail and let it run out
  await evalJs(`window.__p1Preview.transport().seek(222)`);
  await sleep(400);
  await evalJs(`document.querySelector('[aria-label="Play preview"]').click()`);
  await sleep(4200);
  const ended = await evalJs(`(() => ({
    ts: window.__p1Preview.transport().state,
    frame: window.__p1Preview.transport().frame() }))()`);
  cp2("end-of-timeline → 'ended' at program end (288)",
    ended.ts === "ended" && ended.frame === 288, JSON.stringify(ended));
  await evalJs(`document.querySelector('[aria-label="Stop preview"]').click()`);
  await sleep(300);

  /* ---------- 6. fractional-fps timeline ---------- */
  step("6) 30000/1001 timeline — fractional transport");
  await commit(p.id, "timeline.create",
    { name: "P1I12F", fps_num: 30000, fps_den: 1001 });
  const tlF = (await api("GET", `/api/projects/${p.id}/timelines`))
    .find((t) => t.name === "P1I12F");
  await commit(p.id, "timeline.clip.place", {
    timeline_id: tlF.id, track_id:
      (await detail(p.id, tlF.id)).tracks.find((t) => t.kind === "video").id,
    asset_id: a29.id, start_frames: 0 });
  let dF = await detail(p.id, tlF.id);
  const cf29 = dF.clips[0];
  await commit(p.id, "timeline.clip.trim", {
    timeline_id: tlF.id, clip_id: cf29.id, in_frame: 0, out_frame: 90,
    expected_timeline: { id: tlF.id, revision: dF.revision } });
  await openTimelineInUi(p.name, "P1I12F");
  await sleep(1500);
  for (let i = 0; i < 60; i++) {
    const s = await evalJs("window.__p1Preview && window.__p1Preview.state && window.__p1Preview.state()");
    if (s === "ready" || s === "degraded") break;
    await sleep(500);
  }
  r = await requestAndRead(30);
  cp2("29.97 tl frame 30 → src idx 30 (1:1 rate)", r.idx === 30, `idx=${r.idx}`);
  await evalJs(`document.querySelector('[aria-label="Play preview"]').click()`);
  await sleep(1500);
  const fracPlay = await evalJs(`(() => ({
    ts: window.__p1Preview.transport().state,
    frame: window.__p1Preview.transport().frame() }))()`);
  cp2("fractional-fps playback advances (~45f/1.5s)",
    fracPlay.ts === "playing" && fracPlay.frame > 20,
    JSON.stringify(fracPlay));
  await evalJs(`document.querySelector('[aria-label="Pause preview"]').click()`);

  /* ---------- 7. disposal ---------- */
  step("7) lifecycle — hook present, resources bounded");
  const bounded = await evalJs(`(() => {
    const vids = document.querySelectorAll('[data-testid^="p1-src-"]');
    return { sources: vids.length, cvW: window.__p1Preview.canvas().width };
  })()`);
  cp2("bounded decoded sources (≤6)", bounded.sources <= 6,
    JSON.stringify(bounded));

  /* ---------- report ---------- */
  fs.writeFileSync(`${OUT}\\report.json`, JSON.stringify(report, null, 2));
  fs.writeFileSync(`${OUT}\\log.txt`, LOG.join("\n") + "\n");
  const failed = report.checks.filter(([, c]) => !c);
  console.log(`\n${failed.length ? "FAIL" : "PASS"} — ${report.checks.length - failed.length}/${report.checks.length} checks`);
  if (failed.length) {
    for (const [n] of failed) console.log(`   ✗ ${n}`);
    process.exit(1);
  }
  process.exit(0);
}
main().catch((e) => {
  console.error("FATAL", e);
  try {
    fs.writeFileSync(`${OUT}\\fatal.txt`, String(e && e.stack || e));
  } catch { /* */ }
  process.exit(1);
});
