// AVEP-P1-P3 acceptance — source media proxies, real runtime.
// Tauri WebView2 host (CDP --remote-debugging-port) + vite dev (:1420)
// + worktree backend sidecar. Deterministic fixtures:
//   · counter video — frame index encoded as an 8×2 luminance bit-grid,
//     encoded at 1280×720 so a p540 proxy is 960×540: the decoded
//     element's videoWidth proves WHICH representation is decoding
//     while the grid proves WHICH frame is presented
//   · 440Hz wav — original-source audio clock (unchanged by proxies)
// Checks (Package J / CP2):
//   A. governed generation → ready row bound to source identity
//   B. Original|Proxy selection binds the proxy element — rVFC-verified
//     decoded-frame identity identical to the original mapping
//   C. canonical geometry + transform unchanged by proxy dims
//   D. transport + audio clock through the proxy representation
//   E. honest missing/stale surfaces — refused ops, never fallback
//   F. delete through the governed path → selection reports missing
// Evidence: unique run dir per invocation (P2 — nothing overwrites).
// Usage: node scripts/cdp-p3-acceptance.cjs [PORT] [OUT] [FFMPEG_BIN]
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const PORT = process.argv[2] || "9227";
const RUN = `p3run-${Date.now()}`;
const OUT = process.argv[3]
  ? path.join(process.argv[3], RUN)
  : `docs/p3-evidence/${RUN}`;
const FFMPEG_BIN = process.argv[4]
  || path.resolve("backend/vendor/ffmpeg/bin");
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
    idempotency_key: `p3-${type}-${Date.now()}-${Math.random()}` });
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

/* ── index-grid PGM frames (same encoding as the I12 acceptance):
 * bit k of the frame index is a white cell at column k; byte0 on
 * y∈[4,22), byte1 on y∈[28,46), cells 16px in a 128×72 PGM — then
 * nearest-neighbor ×10 to 1280×720 at encode so the proxy's 960×540
 * is distinguishable from the source's 1280×720. ── */
const W = 128, H = 72, S = 10;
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

/* Canvas-space grid readback at ×10 fixture scale; dx/dy compensate a
 * canonical transform shift of the decoded picture. */
const PIX_HELPERS = `(() => {
  const cv = window.__p1Preview.canvas();
  const ctx = cv.getContext("2d");
  window.__p3px = (x, y) => [...ctx.getImageData(x, y, 1, 1).data.slice(0, 3)];
  window.__p3idx = (dx = 0, dy = 0) => {
    let lo = 0, hi = 0;
    for (let i = 0; i < 8; i++) {
      if (window.__p3px(i * 160 + 80 + dx, 130 + dy)[0] > 128) lo |= 1 << i;
      if (window.__p3px(i * 160 + 80 + dx, 370 + dy)[0] > 128) hi |= 1 << i;
    }
    return lo | (hi << 8);
  };
  return true; })()`;
const readIdx = async (dx = 0, dy = 0) => { await evalJs(PIX_HELPERS); return evalJs(`window.__p3idx(${dx},${dy})`); };
const px = async (x, y) => { await evalJs(PIX_HELPERS); return evalJs(`window.__p3px(${x},${y})`); };
const requestAndRead = async (n) => {
  const r = await evalJs(`window.__p1Preview.requestFrame(${n})`);
  return { ret: r, idx: r === null ? null : await readIdx() };
};
const setSource = (v) => evalJs(`(() => {
  const sel = document.querySelector('[data-testid="preview-source"]');
  if (!sel) return "no-select";
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLSelectElement.prototype, "value").set;
  setter.call(sel, ${JSON.stringify(v)});
  sel.dispatchEvent(new Event("change", { bubbles: true }));
  return true; })()`);
const sourceEls = () => evalJs(`(() => ({
  orig: [...document.querySelectorAll('[data-testid^="p1-src-"]')]
    .map((e) => e.videoWidth || 0),
  proxy: [...document.querySelectorAll('[data-testid^="p1-px-"]')]
    .map((e) => e.videoWidth || 0) }))()`);

const clickBtn = (text, exact = false) => evalJs(`(() => {
  const b = [...document.querySelectorAll("button,a")]
    .find(e => { const t = e.textContent.trim();
      return ${exact} ? t === ${JSON.stringify(text)} : t.startsWith(${JSON.stringify(text)}); });
  if (b) { b.click(); return true; } return false; })()`);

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
}

async function main() {
  const report = { run: RUN, checks: [], proxy: null, drift: null };
  const chk = (name, cond, extra = "") => {
    report.checks.push([name, !!cond, extra]);
    ok(`${name}: ${cond ? "OK" : "FAIL"} ${extra}`);
    if (!cond) report.failed = (report.failed || 0) + 1;
  };

  step("0) attach — WebView2 CDP + sidecar backend");
  await attachWs();
  await send("Page.enable");
  const info = await evalJs(`(async () => {
    const { getBackendInfo } = await import("/src/api/client.ts");
    return await getBackendInfo(); })()`);
  API = info.baseUrl; TOKEN = info.token;
  const health = await api("GET", "/health");
  ok(`backend ${health.version || "?"} @ ${API} (app runtime)`);

  /* ---------- 1. fixtures ---------- */
  step("1) fixtures — 1280×720 index-grid counter video + tone");
  const MD = `${OUT}\\media`; fs.mkdirSync(MD, { recursive: true });
  const dir = `${MD}\\c24`; fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 120; i++) {
    fs.writeFileSync(`${dir}\\f${String(i).padStart(4, "0")}.pgm`, pgmFrame(i));
  }
  const v24 = `${MD}\\c24.mp4`;
  ffmpeg(["-y", "-framerate", "24", "-i", `${dir}\\f%04d.pgm`,
    "-vf", "scale=1280:720:flags=neighbor",
    "-c:v", "libopenh264", "-b:v", "4M", "-pix_fmt", "yuv420p", v24]);
  const tone = `${MD}\\tone440.wav`;
  ffmpeg(["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=12",
    "-ar", "48000", "-ac", "2", tone]);
  const pr = ffprobe(v24);
  const vs = pr.streams.find((s) => s.codec_type === "video");
  ok(`counter24: ${vs.codec_name} ${vs.width}x${vs.height} ${vs.nb_frames}f ${vs.r_frame_rate}`);

  /* ---------- 2. project + timeline ---------- */
  step("2) project + imports + FILM-24 timeline");
  const p = await api("POST", "/api/projects", { name: `P3-${Date.now()}` });
  const importOne = async (f, kind) => {
    const ra = await commit(p.id, "asset.import",
      { source_path: path.resolve(f), kind });
    await waitJob(p.id, ra.job_id);
  };
  await importOne(v24, "video");
  await importOne(tone, "audio");
  const assets = (await api("GET", `/api/projects/${p.id}/assets?limit=50`)).items;
  const a24 = assets.find((a) => a.name.includes("c24"));
  const aWav = assets.find((a) => a.name.includes("tone440"));
  ok(`imported assets: video ${a24.id.slice(0, 6)} audio ${aWav.id.slice(0, 6)}`);

  await commit(p.id, "timeline.create", { name: "P3TL", fps_num: 24, fps_den: 1 });
  const tl = (await api("GET", `/api/projects/${p.id}/timelines`))
    .find((t) => t.name === "P3TL");
  let d = await detail(p.id, tl.id);
  await commit(p.id, "timeline.track.add",
    { timeline_id: tl.id, kind: "audio", name: "A1-tone" });
  d = await detail(p.id, tl.id);
  const v1 = d.tracks.find((t) => t.kind === "video");
  const a1 = d.tracks.find((t) => t.kind === "audio");
  const pin = () => ({ expected_timeline: { id: tl.id, revision: d.revision } });
  const cMain = await (async () => {
    const before = new Set(d.clips.map((x) => x.id));
    await commit(p.id, "timeline.clip.place", {
      timeline_id: tl.id, track_id: v1.id, asset_id: a24.id,
      start_frames: 0, ...pin() });
    d = await detail(p.id, tl.id);
    return d.clips.find((x) => !before.has(x.id));
  })();
  await commit(p.id, "timeline.clip.trim", {
    timeline_id: tl.id, clip_id: cMain.id, in_frame: 10, out_frame: 110,
    ...pin() });
  d = await detail(p.id, tl.id);
  // animated clip: canonical pos_x linear 0→32, pos_y hold 20 — the
  // transform is read on real decoded pixels at shifted grid coords.
  const cAnim = await (async () => {
    const before = new Set(d.clips.map((x) => x.id));
    await commit(p.id, "timeline.clip.place", {
      timeline_id: tl.id, track_id: v1.id, asset_id: a24.id,
      start_frames: 100, allow_duplicate: true, ...pin() });
    d = await detail(p.id, tl.id);
    return d.clips.find((x) => !before.has(x.id));
  })();
  await commit(p.id, "timeline.clip.trim", {
    timeline_id: tl.id, clip_id: cAnim.id, in_frame: 10, out_frame: 40,
    ...pin() });
  d = await detail(p.id, tl.id);
  const animSet = async (param, frame, value, interp) => {
    await commit(p.id, "timeline.anim.set", {
      timeline_id: tl.id, clip_id: cAnim.id, param, frame, value,
      interp, ...pin() });
    d = await detail(p.id, tl.id);
  };
  await animSet("pos_x", 0, 0, "linear");
  await animSet("pos_x", 20, 32, "linear");
  await animSet("pos_y", 0, 20, "hold");
  await commit(p.id, "timeline.clip.place", {
    timeline_id: tl.id, track_id: a1.id, asset_id: aWav.id,
    start_frames: 0, ...pin() });
  d = await detail(p.id, tl.id);
  ok(`timeline r${d.revision}: ${d.clips.length} clips — main[0,100) anim[100,130) tone`);

  /* ---------- 3. governed proxy generation ---------- */
  step("3) governed generation — asset.proxy.generate p540");
  const gen = await commit(p.id, "asset.proxy.generate",
    { asset_id: a24.id, profile: "p540" });
  chk("generation is a job (governed path)", !!gen.job_id, `job=${gen.job_id}`);
  const job = await waitJob(p.id, gen.job_id);
  const pxList = await api("GET", `/api/projects/${p.id}/proxies`);
  const row = pxList.proxies.find((x) => x.profile === "p540");
  chk("proxy row ready + bound to the imported source sha",
    !!row && row.status === "ready" && row.source_sha256 === a24.sha256,
    row ? `${row.status} sha=${row.source_sha256.slice(0, 8)}` : "none");
  chk("proxy dims are the contract target (960×540 — never upscaled)",
    row && row.width === 960 && row.height === 540,
    row ? `${row.width}×${row.height}` : "none");
  chk("proxy blob serves authenticated video/mp4",
    !!row.file_url, row.file_url || "no url");
  if (row.file_url) {
    const fr = await fetch(`${API}${row.file_url}`,
      { headers: { "X-Atomic-Token": TOKEN } });
    chk("file route 200 + mp4 bytes",
      fr.ok && (fr.headers.get("content-type") || "").includes("mp4"),
      `${fr.status} ${fr.headers.get("content-type")}`);
    await fr.arrayBuffer();
  }
  report.proxy = { profile: "p540", row, job: { id: job.id,
    result: job.result_json } };
  // Verified reuse: identical request returns fast through dedup.
  const gen2 = await commit(p.id, "asset.proxy.generate",
    { asset_id: a24.id, profile: "p540" });
  const job2 = await waitJob(p.id, gen2.job_id);
  const reused = !!(job2.result_json && job2.result_json.reused === true);
  chk("identical request dedups to verified reuse (no re-encode)",
    reused, JSON.stringify(job2.result_json || {}).slice(0, 160));

  /* ---------- 4. UI baseline — Original ---------- */
  step("4) UI — original-source decoded-frame baseline");
  await openTimelineInUi(p.name, "P3TL");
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
  }
  const st0 = await evalJs("window.__p1Preview.state()");
  chk("player attached (original mode)", st0 === "ready", `state=${st0}`);
  let r = await requestAndRead(20);
  chk("ORIGINAL: frame 20 → src idx 30 (in=10+cf20)",
    r.ret === 20 && r.idx === 30, `idx=${r.idx}`);
  let els = await sourceEls();
  chk("original <video> element bound (p1-src, 1280 wide)",
    els.orig.length > 0 && els.orig[0] === 1280, JSON.stringify(els));

  /* ---------- 5. Proxy selection ---------- */
  step("5) select Proxy 540p — decoded proxy frames");
  const frameBefore = await evalJs("window.__p1Preview.frame()");
  const selOk = await setSource("p540");
  chk("source selector offers + accepts Proxy 540p", selOk === true);
  await sleep(1500);
  const frameAfter = await evalJs("window.__p1Preview.frame()");
  chk("logical timeline frame preserved across the switch",
    frameAfter === frameBefore, `${frameBefore} → ${frameAfter}`);
  els = await sourceEls();
  chk("proxy <video> element bound (p1-px, 960 wide — real proxy decode)",
    els.proxy.length > 0 && els.proxy[0] === 960, JSON.stringify(els));
  r = await requestAndRead(20);
  chk("PROXY: frame 20 → src idx 30 — identical mapping",
    r.ret === 20 && r.idx === 30, `idx=${r.idx}`);
  r = await requestAndRead(0);
  chk("PROXY: frame 0 → src idx 10", r.idx === 10, `idx=${r.idx}`);
  r = await requestAndRead(99);
  chk("PROXY: clip-boundary frame 99 → src idx 109", r.idx === 109,
    `idx=${r.idx}`);
  // canonical transform on proxy pixels: cf5 → pos_x 8, pos_y 20.
  r = await requestAndRead(105);
  const idx105 = await readIdx(8, 20);
  chk("PROXY: transform cf5 → idx 15 read at the shifted grid (+8/+20)",
    r.ret === 105 && idx105 === 15, `idx=${idx105}`);
  const opGeo = await evalJs(
    `(() => { const o = window.__p1Preview.coord().currentOps
        .find((x) => x.kind === "clip") || window.__p1Preview.coord().currentOps[0];
      return { fittedW: o.fittedW, fittedH: o.fittedH,
        canvasW: window.__p1Preview.canvas().width }; })()`);
  chk("canonical fit uses SOURCE geometry (1280×720, not proxy 960×540)",
    opGeo.fittedW === 1280 && opGeo.canvasW === 1280,
    JSON.stringify(opGeo));

  /* ---------- 6. Transport through the proxy ---------- */
  step("6) CP2 — transport + original audio clock under proxy decode");
  await evalJs(`document.querySelector('[aria-label="Play preview"]').click()`);
  await sleep(1500);
  const playing = await evalJs(`(() => ({
    ts: window.__p1Preview.transport().state,
    frame: window.__p1Preview.transport().frame(),
    eng: window.__p1Preview.engine() ? window.__p1Preview.engine().state : null,
  }))()`);
  chk("playback advances through proxy decode",
    playing.ts === "playing" && playing.frame > 10,
    JSON.stringify(playing));
  chk("audio clock still the original-source engine",
    playing.eng === "playing", `eng=${playing.eng}`);
  await evalJs(`document.querySelector('[aria-label="Pause preview"]').click()`);
  await sleep(300);
  const f1 = await evalJs("window.__p1Preview.transport().frame()");
  await sleep(700);
  const f2 = await evalJs("window.__p1Preview.transport().frame()");
  chk("pause freezes the position", f1 === f2, `${f1} → ${f2}`);
  await evalJs(`window.__p1Preview.transport().seek(0)`);
  await sleep(600);
  await evalJs(`document.querySelector('[aria-label="Next frame"]').click()`);
  await sleep(600);
  chk("frame-step +1 lands exact proxy src idx 11",
    (await readIdx()) === 11, `idx=${await readIdx()}`);
  await evalJs(`window.__p1Preview.transport().seek(30)`);
  await sleep(700);
  chk("seek(30) under proxy → src idx 40", (await readIdx()) === 40,
    `idx=${await readIdx()}`);

  /* ---------- 7. Honest missing/stale surfaces ---------- */
  step("7) unsupported selection → refused, never silent fallback");
  await setSource("p1080");
  await sleep(1200);
  const miss = await evalJs(`(async () => {
    const r = await window.__p1Preview.requestFrame(20);
    const op = window.__p1Preview.coord().currentOps
      .find((x) => x.kind === "refused");
    const diags = document.querySelector('[data-testid="preview-diags"]');
    const els = [...document.querySelectorAll('[data-testid^="p1-px-"]')];
    return { ret: r, refused: !!op, diags: diags?.textContent || "",
      pxEls: els.length }; })()`);
  chk("missing p1080 → refused op + diagnostic (no proxy element, "
    + "no silent original)", miss.refused && /notice/i.test(miss.diags)
    && miss.pxEls === 0, JSON.stringify(miss));
  const missPx = await px(640, 360); // centre — inside the panel fill
  chk("refused placeholder painted (honest surface)",
    missPx[0] > 20 && missPx[0] < 50 && missPx[2] > 35 && missPx[2] < 70,
    `px=${missPx}`);

  /* ---------- 8. Switch back + delete lifecycle ---------- */
  step("8) Original re-binds; governed delete → selection reports missing");
  await setSource("original");
  await sleep(1500);
  r = await requestAndRead(20);
  els = await sourceEls();
  chk("ORIGINAL restored: idx 30 + p1-src element",
    r.idx === 30 && els.orig.length > 0 && els.orig[0] === 1280,
    `idx=${r.idx} els=${JSON.stringify(els)}`);
  // Delete through the panel's governed control — the app's own
  // commitCommand updates the store's revision pin, which refreshes
  // proxy rows in the player + coordinator (the honest lifecycle).
  await evalJs(
    `document.querySelector('[data-testid="proxy-panel-toggle"]').click()`);
  await sleep(800);
  const delOk = await evalJs(`(() => {
    const box = document.querySelector(
      '[data-testid="proxy-asset-${a24.id.slice(-6)}"]');
    if (!box) return "no-asset";
    const rowEl = [...box.querySelectorAll("div")].find((d) =>
      d.querySelector('[data-testid$="-p540"]'));
    const btn = rowEl && [...rowEl.querySelectorAll("button")]
      .find((b) => b.textContent.trim() === "Delete");
    if (!btn) return "no-btn";
    btn.click(); return true; })()`);
  chk("panel delete control present (governed UI path)",
    delOk === true, String(delOk));
  await sleep(2000); // commit + revision pin + row refresh
  const pxAfter = await api("GET", `/api/projects/${p.id}/proxies`);
  chk("delete removes the row (governed path)",
    !pxAfter.proxies.some((x) => x.id === row.id),
    `${pxAfter.proxies.length} rows left`);
  await setSource("p540");
  await sleep(1200);
  const gone = await evalJs(`(async () => {
    await window.__p1Preview.requestFrame(20);
    const op = window.__p1Preview.coord().currentOps
      .find((x) => x.kind === "refused");
    const diags = document.querySelector('[data-testid="preview-diags"]');
    return { refused: !!op, diags: diags?.textContent || "" }; })()`);
  chk("deleted proxy reports missing — explicit selection required",
    gone.refused && /notice/i.test(gone.diags), JSON.stringify(gone));

  /* ---------- report ---------- */
  fs.writeFileSync(`${OUT}\\report.json`, JSON.stringify(report, null, 2));
  fs.writeFileSync(`${OUT}\\log.txt`, LOG.join("\n") + "\n");
  const failed = report.checks.filter(([, c]) => !c);
  console.log(`\n${failed.length ? "FAIL" : "PASS"} — ${report.checks.length - failed.length}/${report.checks.length} checks → ${OUT}`);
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
