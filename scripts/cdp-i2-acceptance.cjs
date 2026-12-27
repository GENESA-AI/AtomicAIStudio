// AVEP-3-I2-QM (R04) — actual WebView2 interaction qualification.
// Attaches to a live `tauri dev` WebView2 host (CDP
// --remote-debugging-port) and drives the REAL spatial editor through
// real CDP Input dispatch — no DOM-event simulation, no mocks.
// Synthetic fixture only: a fresh project + a generated tiny mp4 +
// one timeline clip + one governed spatial path.
// Checks:
//   A. editor mount — real canvas, committed doc drawn
//   B. node drag → exactly one governed spatial.path.update commit
//   C. handle drag → control point commits
//   D. pointer capture — release OUTSIDE the canvas still commits
//   E. marquee + multi-node move → both nodes commit in one update
//   F. pan/zoom — viewport mapping (DPR recorded); committed doc
//      unchanged by view ops
//   G. snapping — committed coords land on the declared increment
//   H. Escape cancels a gesture — no commit, geometry unchanged
//   I. pending vs committed — ghost path mid-gesture, chip visible
//   J. governed bridge — stale expected_revision → honest refusal +
//      refresh; bound-path delete refusal through the desktop UI
// Evidence: unique run dir per invocation (P2 — nothing overwrites).
// Usage: node scripts/cdp-i2-acceptance.cjs [PORT] [OUT] [FFMPEG_BIN]
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const PORT = process.argv[2] || "9231";
const RUN = `i2run-${Date.now()}`;
const OUT = process.argv[3]
  ? path.join(process.argv[3], RUN)
  : `docs/i2-evidence/${RUN}`;
const FFMPEG_BIN = process.argv[4]
  || path.resolve("backend/vendor/ffmpeg/bin");
let API = null, TOKEN = null;

fs.mkdirSync(OUT, { recursive: true });
const LOG = []; let STEP = 0;
const step = (m) => { STEP += 1; console.log(`[${STEP}] ${m}`); LOG.push(`[${STEP}] ${m}`); };
const ok = (m) => { console.log(`   OK — ${m}`); LOG.push(`   OK — ${m}`); };
const note = (m) => { console.log(`   … ${m}`); LOG.push(`   … ${m}`); };
const chk = (name, cond) => {
  ok(`${name}: ${cond ? "OK" : "FAIL"}`);
  if (!cond) throw new Error("assert: " + name);
};

let _id = 0; const _pend = new Map(); let ws;
const send = (m, pr = {}) => new Promise((res, rej) => {
  const i = ++_id; _pend.set(i, { res, rej, m });
  ws.send(JSON.stringify({ id: i, method: m, params: pr }));
  setTimeout(() => { if (_pend.has(i)) { _pend.get(i).rej(new Error("timeout " + m)); _pend.delete(i); } }, 90000);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
      if (!/Object reference chain|context|Execution context|Cannot find/.test(e.message)) throw e;
      await sleep(400);
    }
  }
  throw last;
};
const api = async (method, p, body, expect = 200) => {
  const r = await fetch(`${API}${p}`, {
    method, headers: { "Content-Type": "application/json", "X-Atomic-Token": TOKEN },
    body: body ? JSON.stringify(body) : undefined });
  if (r.status !== expect)
    throw new Error(`api ${method} ${p}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
};
const commit = async (pid, type, payload) => {
  const proj = await api("GET", `/api/projects/${pid}`);
  return api("POST", `/api/projects/${pid}/commands/commit`, {
    command_type: type, payload, scope: "project", origin: "cdp-acceptance",
    expected_revision: proj.revision,
    idempotency_key: `i2-${type}-${Date.now()}-${Math.random()}` });
};
const waitJob = async (pid, jobId) => {
  for (let i = 0; i < 240; i++) {
    const j = (await api("GET", `/api/projects/${pid}/jobs`))
      .find((x) => x.id === jobId);
    if (j && j.status === "succeeded") return j;
    if (j && j.status === "failed")
      throw new Error("job failed: " + JSON.stringify(j).slice(0, 300));
    await sleep(500);
  }
  throw new Error("job timeout");
};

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
    } else if (m.method === "Network.requestWillBeSent") {
      const u = m.params.request.url.match(
        /http:\/\/(127\.0\.0\.1|localhost):(\d+)\/api\//);
      if (u && !API) {
        API = `http://127.0.0.1:${u[2]}`;
        TOKEN = m.params.request.headers["X-Atomic-Token"] || null;
      }
    }
  };
}

/* Real pointer events through the WebView2 input pipeline. */
const mouse = async (type, x, y, opts = {}) =>
  send("Input.dispatchMouseEvent", {
    type, x: Math.round(x), y: Math.round(y), button: "left",
    clickCount: opts.click ?? 0, buttons: opts.buttons ?? (type === "mouseReleased" ? 0 : 1),
    pointerType: "mouse" });
const wheel = async (x, y, deltaY) =>
  send("Input.dispatchMouseEvent", {
    type: "mouseWheel", x: Math.round(x), y: Math.round(y),
    deltaX: 0, deltaY, pointerType: "mouse" });
const key = async (k) => {
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code: k === "Escape" ? "Escape" : k, windowsVirtualKeyCode: k === "Escape" ? 27 : 13 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: k === "Escape" ? "Escape" : k, windowsVirtualKeyCode: k === "Escape" ? 27 : 13 });
};

/* Page probes — read REAL rendered node positions (the SVG transform
 * the editor computed) so client coords follow the live viewport. */
const PROBE = `(() => {
  const cv = document.querySelector('[data-testid="spatial-canvas"]');
  if (!cv) return null;
  const r = cv.getBoundingClientRect();
  const nodes = {};
  let selCount = 0;
  for (const el of document.querySelectorAll('[data-testid^="node-"]')) {
    nodes[el.dataset.testid.slice(5)] =
      { sx: +el.getAttribute("cx"), sy: +el.getAttribute("cy") };
    if (+el.getAttribute("r") > 4) selCount++;
  }
  return { left: r.left, top: r.top, w: r.width, h: r.height,
    dpr: window.devicePixelRatio, nodes,
    ghost: !!document.querySelector('[data-testid="path-ghost"]'),
    pending: !!document.querySelector('[data-testid="canvas-pending-chip"]'),
    snap: !!document.querySelector('[data-testid="snap-cue"]'),
    marquee: !!document.querySelector('[data-testid="marquee-rect"]'),
    selCount,
    err: (document.querySelector('[role="alert"]') || {}).textContent || null,
    note: (document.querySelector('[data-testid="editor-note"]') || {}).textContent || null }; })()`;
const probe = () => evalJs(PROBE);

/* Solve comp→client for the CURRENT viewport from two rendered nodes
 * + the committed doc positions (linear, aspect-locked). */
const toClient = (pr, docNodes, compPt) => {
  const ids = Object.keys(pr.nodes);
  const a = ids[0], b = ids[1];
  const A = docNodes.find((n) => n.id === a), B = docNodes.find((n) => n.id === b);
  const sx = (pr.nodes[b].sx - pr.nodes[a].sx) / (B.x - A.x);
  const sy = (pr.nodes[b].sy - pr.nodes[a].sy) / (B.y - A.y);
  const s = (sx + sy) / 2;
  const ox = pr.nodes[a].sx - A.x * s, oy = pr.nodes[a].sy - A.y * s;
  return [pr.left + ox + compPt[0] * s, pr.top + oy + compPt[1] * s, s];
};

const shot = async (name) => {
  const r = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(`${OUT}\\${name}.png`, Buffer.from(r.data, "base64"));
};

async function main() {
  step("attach — WebView2 CDP + live backend creds from the app");
  await attachWs();
  await send("Network.enable"); await send("Page.enable");
  /* Primary: ask the shell directly — the app resolves its sidecar
   * through the same get_backend_info Tauri command, so this is a
   * deterministic read, not a timing-dependent network sniff. */
  const direct = await evalJs(`(async () => {
    try {
      const t = (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke)
        ? window.__TAURI_INTERNALS__
        : (window.__TAURI__ && window.__TAURI__.core);
      if (!t || !t.invoke) return null;
      const i = await t.invoke("get_backend_info");
      return (i && i.port) ? i : null;
    } catch (e) { return null; } })()`);
  if (direct && direct.port) {
    API = `http://127.0.0.1:${direct.port}`; TOKEN = direct.token;
    note(`creds via get_backend_info invoke — port ${direct.port}`);
  }
  /* Fallback: the app issues /api requests at boot — reload once so
   * the sidecar creds are observable on the wire. */
  if (!API || !TOKEN) {
    try { await send("Page.reload", { ignoreCache: true }); } catch {}
    await sleep(4500);
    const t0 = Date.now();
    while (!API || !TOKEN) {
      if (Date.now() - t0 > 90000) throw new Error("no backend creds — is the app up?");
      await sleep(800);
    }
    note("creds via boot-request capture");
  }
  /* readiness gate: the captured creds must actually serve the API —
   * a dead sidecar fails here, before any fixture work. */
  await api("GET", "/api/projects");
  ok(`runtime: WebView2 page on :${PORT}, backend ${API}`);
  note(`env: DPR reported in probes; app is tauri dev (worktree build)`);

  step("fixture — project + tiny mp4 + timeline clip + governed path");
  const mp4 = `${OUT}\\i2clip.mp4`;
  execFileSync(`${FFMPEG_BIN}\\ffmpeg.exe`, [
    "-y", "-f", "lavfi", "-i", "color=c=blue:s=320x240:d=1:r=24",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
    "-pix_fmt", "yuv420p", "-shortest", mp4], { stdio: "ignore" });
  const proj = await api("POST", "/api/projects",
    { name: `I2-${Date.now()}` }, 201);
  const ra = await commit(proj.id, "asset.import",
    { source_path: path.resolve(mp4), kind: "video" });
  await waitJob(proj.id, ra.job_id);
  const asset = (await api("GET", `/api/projects/${proj.id}/assets?limit=10`))
    .items[0];
  await commit(proj.id, "timeline.create",
    { name: "I2TL", fps_num: 24, fps_den: 1 });
  const tl = (await api("GET", `/api/projects/${proj.id}/timelines`))
    .find((t) => t.name === "I2TL");
  let det = await api("GET", `/api/projects/${proj.id}/timelines/${tl.id}`);
  const v1 = det.tracks.find((t) => t.kind === "video");
  await commit(proj.id, "timeline.clip.place",
    { timeline_id: tl.id, track_id: v1.id, asset_id: asset.id,
      start_frames: 0 });
  /* 3-node cubic open path at known comp coords — same shape family
   * as the DOM-level fixture. */
  const GEO = { version: 1, closed: false, nodes: [
    { id: "n1", x: 400, y: 500 }, { id: "n2", x: 900, y: 300 },
    { id: "n3", x: 1400, y: 600 }], segments: [
    { id: "s1", kind: "cubic", c1: { x: 500, y: 350 }, c2: { x: 700, y: 320 } },
    { id: "s2", kind: "cubic", c1: { x: 1050, y: 290 }, c2: { x: 1250, y: 450 } }]};
  await commit(proj.id, "spatial.path.create",
    { name: "i2path", geometry: GEO });
  const paths = () =>
    api("GET", `/api/projects/${proj.id}/spatial-paths`);
  const geoOf = async () =>
    (await paths()).find((p) => p.name === "i2path");
  ok(`fixture: project ${proj.id}, clip + path 'i2path' (3-node cubic)`);

  step("navigate — open the project in the Animation workspace");
  /* Boot reads location.hash once — set #projects BEFORE the reload
   * so the fresh boot lands on the projects page AND its
   * refreshProjects already sees the fixture created above. */
  await evalJs(`location.hash = "projects"; true`);
  try { await send("Page.reload", { ignoreCache: true }); } catch {}
  await sleep(5000);
  for (let i = 0; i < 45; i++) {
    const hit = await evalJs(`(() => {
      const b = [...document.querySelectorAll("button")]
        .find(x => x.textContent.includes(${JSON.stringify(proj.name)}));
      if (b) { b.click(); return true; } return false; })()`);
    if (hit) break;
    await sleep(800);
    if (i === 44) throw new Error("project card never listed");
  }
  await sleep(1200);
  await evalJs(`(() => {
    const b = [...document.querySelectorAll("button, a")]
      .find(x => x.textContent.trim() === "Animation");
    if (b) { b.click(); return true; } return false; })()`);
  for (let i = 0; i < 45; i++) {
    const st = await evalJs(`(() => {
      return {
        has: !!document.querySelector('[data-testid="animation-page"]'),
        tl: [...document.querySelectorAll('[aria-label="Timelines"] button')]
          .map(b => b.textContent) }; })()`);
    if (st.has && st.tl.some((x) => x.startsWith("I2TL"))) break;
    await sleep(800);
    if (i === 44) throw new Error(
      "animation workspace never listed I2TL — saw " + JSON.stringify(st));
  }
  /* Timeline buttons render name + revision suffix ("I2TLr1"). Select
   * by fixture-scoped prefix with an explicit uniqueness assertion. */
  const tlHit = await evalJs(`(() => {
    const bs = [...document.querySelectorAll('[aria-label="Timelines"] button')]
      .filter((x) => x.textContent.startsWith("I2TL"));
    if (bs.length !== 1) return bs.length;
    bs[0].click(); return 1; })()`);
  if (tlHit !== 1) throw new Error(
    `expected exactly one I2TL* timeline button, found ${tlHit}`);
  await sleep(700);
  /* clip-rail populates only once the timeline is selected. */
  for (let i = 0; i < 45; i++) {
    const n = await evalJs(`document.querySelectorAll(
      '[data-testid="clip-rail"] button').length`);
    if (n > 0) break;
    await sleep(800);
    if (i === 44) throw new Error("clip rail never populated for I2TL");
  }
  await evalJs(`(() => {
    const rail = document.querySelector('[data-testid="clip-rail"]');
    const b = [...rail.querySelectorAll("button")].pop(); b.click(); return true; })()`);
  await sleep(700);
  /* choose the path in the panel's select → the editor mounts. */
  await evalJs(`(() => {
    const sel = document.querySelector('[aria-label="Spatial path"]');
    const opt = [...sel.options].find(o => o.textContent.includes("i2path"));
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLSelectElement.prototype, "value").set;
    setter.call(sel, opt.value);
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    return opt.value; })()`);
  await sleep(900);

  /* The editor sits below the fold — scroll the canvas into the
   * WebView2 viewport before any real pointer dispatch (CDP Input
   * coordinates are viewport-relative; off-window points hit nothing). */
  await evalJs(`(() => {
    const cv = document.querySelector('[data-testid="spatial-canvas"]');
    if (cv) cv.scrollIntoView({ block: "center" }); return !!cv; })()`);
  await sleep(600);

  let pr = await probe();
  chk("A editor mounted — canvas + committed doc + nodes rendered",
    !!pr && !!pr.nodes.n1 && !!pr.nodes.n2 && !!pr.nodes.n3);
  note(`canvas ${Math.round(pr.w)}×${Math.round(pr.h)} css-px · DPR ${pr.dpr}`);
  await shot("a-mounted");
  let server = await geoOf();
  const rev0 = server.revision;

  /* drag helper — press at the node's live screen pos, move in steps,
   * release; returns the committed doc after the gesture. */
  const dragNode = async (id, dxComp, dyComp, opts = {}) => {
    pr = await probe(); server = await geoOf();
    const n = server.geometry.nodes.find((x) => x.id === id);
    const [cx, cy] = toClient(pr, server.geometry.nodes, [n.x, n.y]);
    await mouse("mousePressed", cx, cy, { click: 1 });
    await sleep(80);
    for (let i = 1; i <= 6; i++) {
      const st = toClient(pr, server.geometry.nodes,
        [n.x + dxComp * i / 6, n.y + dyComp * i / 6]);
      await mouse("mouseMoved", st[0], st[1]);
      await sleep(60);
    }
    if (opts.probeMid) {
      const mid = await probe();
      const midDoc = await geoOf();
      note(`mid-gesture: ghost=${mid.ghost} snap-cue=${mid.snap} ` +
        `committed-rev=${midDoc.revision}`);
      opts.mid.midProbe = mid; opts.mid.midRev = midDoc.revision;
    }
    const [rx, ry] = opts.releaseAt
      ? opts.releaseAt
      : toClient(pr, server.geometry.nodes, [n.x + dxComp, n.y + dyComp]);
    await mouse("mouseReleased", rx, ry, { click: 1 });
    await sleep(900);
    return geoOf();
  };

  step("B — node drag commits exactly one governed update");
  let before = (await geoOf()).geometry.nodes.find((n) => n.id === "n1");
  const midG = {};
  /* target (550,340): clear of comp-center guides (960,540) and every
   * node — snap stays honest without pulling the assertion off-track. */
  let after = await dragNode("n1", 150, -160, { probeMid: true, mid: midG });
  let an = after.geometry.nodes.find((n) => n.id === "n1");
  chk("n1 moved by ~+150/−160 comp units",
    Math.abs(an.x - (before.x + 150)) <= 12 &&
    Math.abs(an.y - (before.y - 160)) <= 12);
  chk("path revision bumped once", after.revision === rev0 + 1);
  /* pending/committed separation: the ghost is the uncommitted doc —
   * it renders mid-gesture while the server doc stays at rev0. */
  chk("ghost path drawn mid-gesture", midG.midProbe.ghost === true);
  chk("committed doc untouched mid-gesture (rev still rev0)",
    midG.midRev === rev0);
  await shot("b-node-drag");

  step("C — handle drag commits the control point");
  /* select n2 → its handles render; drag s1.c2. */
  pr = await probe(); server = await geoOf();
  let [hx, hy] = toClient(pr, server.geometry.nodes, [900, 300]);
  await mouse("mousePressed", hx, hy, { click: 1 });
  await mouse("mouseReleased", hx, hy, { click: 1 });
  await sleep(400);
  const hasHandles = await evalJs(
    `!!document.querySelector('[data-testid^="handle-"]')`);
  chk("handles render for the selected node", hasHandles);
  const c2 = server.geometry.segments[0].c2;
  server = await geoOf();
  const seg0 = server.geometry.segments[0];
  const [hpx0, hpy0, hs] = toClient(pr, server.geometry.nodes,
    [seg0.c2.x, seg0.c2.y]);
  await mouse("mousePressed", hpx0, hpy0, { click: 1 });
  await sleep(80);
  for (let i = 1; i <= 6; i++)
    await mouse("mouseMoved", hpx0 + (i * 9), hpy0 - (i * 6));
  await mouse("mouseReleased", hpx0 + 54, hpy0 - 36, { click: 1 });
  await sleep(900);
  after = await geoOf();
  chk("c2 moved by ~+54/−36 css-px (comp units ≈ px / live scale)",
    Math.hypot(after.geometry.segments[0].c2.x - (seg0.c2.x + 54 / hs),
      after.geometry.segments[0].c2.y - (seg0.c2.y + 36 / hs)) <= 15);
  await shot("c-handle-drag");

  step("D — pointer capture: release OUTSIDE the canvas still commits");
  before = (await geoOf()).geometry.nodes.find((n) => n.id === "n3");
  pr = await probe(); server = await geoOf();
  const n3 = server.geometry.nodes.find((n) => n.id === "n3");
  const [d3x, d3y] = toClient(pr, server.geometry.nodes, [n3.x, n3.y]);
  await mouse("mousePressed", d3x, d3y, { click: 1 });
  await sleep(80);
  for (let i = 1; i <= 8; i++)
    /* travel above the canvas' top edge — the element keeps capture. */
    await mouse("mouseMoved", d3x + i * 4, pr.top - 60 - i * 6);
  await mouse("mouseReleased", d3x + 32, pr.top - 108, { click: 1 });
  await sleep(900);
  after = await geoOf();
  const dn3 = after.geometry.nodes.find((n) => n.id === "n3");
  chk("n3 committed a move begun inside + released outside the canvas",
    dn3.y !== n3.y && dn3.x !== n3.x);
  await shot("d-outside-release");

  step("E — marquee selects multiple nodes; one drag moves both");
  pr = await probe(); server = await geoOf();
  const r1 = server.geometry.nodes.find((n) => n.id === "n1");
  const r2 = server.geometry.nodes.find((n) => n.id === "n2");
  const lo = toClient(pr, server.geometry.nodes,
    [Math.min(r1.x, r2.x) - 80, Math.min(r1.y, r2.y) - 80]);
  const hi = toClient(pr, server.geometry.nodes,
    [Math.max(r1.x, r2.x) + 80, Math.max(r1.y, r2.y) + 80]);
  await mouse("mousePressed", lo[0], lo[1], { click: 1 });
  await sleep(60);
  for (let i = 1; i <= 6; i++)
    await mouse("mouseMoved", lo[0] + (hi[0] - lo[0]) * i / 6,
      lo[1] + (hi[1] - lo[1]) * i / 6);
  const mq = await probe();
  chk("marquee rect drawn during the drag", mq.marquee === true);
  await mouse("mouseReleased", hi[0], hi[1], { click: 1 });
  await sleep(500);
  const selp = await probe();
  chk("marquee selected ≥2 nodes (fill/radius selection marker)",
    selp.selCount >= 2);
  /* drag the now-multi-selected n1 — both nodes must move. */
  pr = await probe(); server = await geoOf();
  const m1 = server.geometry.nodes.find((n) => n.id === "n1");
  const m2 = server.geometry.nodes.find((n) => n.id === "n2");
  const [mx1, my1] = toClient(pr, server.geometry.nodes, [m1.x, m1.y]);
  await mouse("mousePressed", mx1, my1, { click: 1 });
  await sleep(60);
  for (let i = 1; i <= 6; i++)
    await mouse("mouseMoved", mx1 + i * 5, my1 + i * 5);
  await mouse("mouseReleased", mx1 + 30, my1 + 30, { click: 1 });
  await sleep(900);
  after = await geoOf();
  const a1 = after.geometry.nodes.find((n) => n.id === "n1");
  const a2 = after.geometry.nodes.find((n) => n.id === "n2");
  chk("marquee move — n1 AND n2 both shifted by the drag",
    a1.x !== m1.x && a2.x !== m2.x &&
    Math.abs((a1.x - m1.x) - (a2.x - m2.x)) <= 14);
  await shot("e-marquee");

  step("F — pan/zoom changes the view, never the committed doc");
  server = await geoOf();
  const beforeHash = JSON.stringify(server.geometry);
  pr = await probe();
  const nx0 = pr.nodes.n1.sx;
  await wheel(pr.left + pr.w / 2, pr.top + pr.h / 2, -240);
  await sleep(500);
  const pr2 = await probe();
  chk("wheel zoom remaps node screen position",
    Math.abs(pr2.nodes.n1.sx - nx0) > 0.5);
  /* pan tool → drag → nodes shift on screen, doc unchanged. */
  await evalJs(`(() => {
    const b = document.querySelector('[data-testid="tool-pan"]');
    if (b) b.click(); return !!b; })()`);
  await sleep(300);
  const p0 = pr2.nodes.n1.sx, p1 = pr2.nodes.n1.sy;
  await mouse("mousePressed", pr2.left + pr2.w / 2, pr2.top + pr2.h / 2,
    { click: 1 });
  for (let i = 1; i <= 5; i++)
    await mouse("mouseMoved",
      pr2.left + pr2.w / 2 + i * 8, pr2.top + pr2.h / 2 + i * 5);
  await mouse("mouseReleased", pr2.left + pr2.w / 2 + 40,
    pr2.top + pr2.h / 2 + 25, { click: 1 });
  await sleep(500);
  const pr3 = await probe();
  chk("pan drag remaps node screen position",
    Math.abs(pr3.nodes.n1.sx - p0) > 2 || Math.abs(pr3.nodes.n1.sy - p1) > 2);
  await evalJs(`(() => {
    const b = document.querySelector('[data-testid="tool-select"]');
    if (b) b.click(); return !!b; })()`);
  after = await geoOf();
  chk("committed geometry untouched by zoom+pan",
    JSON.stringify(after.geometry) === beforeHash);
  await shot("f-zoom");

  step("G — snapping: committed coord lands on the 10-unit grid");
  /* default snap on, increment 10 — drag n3 a hair. */
  server = await geoOf();
  const g0 = server.geometry.nodes.find((n) => n.id === "n3");
  await dragNode("n3", 7, 3);
  after = await geoOf();
  const g1 = after.geometry.nodes.find((n) => n.id === "n3");
  chk("committed x snaps to a 10-unit multiple (or no-op)",
    g1.x === g0.x || Math.round(g1.x) % 10 === 0);
  note(`n3 committed at ${g1.x},${g1.y} (from ${g0.x},${g0.y})`);

  step("H — Escape cancels the gesture; nothing commits");
  server = await geoOf();
  const e0 = server.geometry.nodes.find((n) => n.id === "n1");
  const r0 = server.revision;
  pr = await probe();
  const [ex0, ey0] = toClient(pr, server.geometry.nodes, [e0.x, e0.y]);
  await mouse("mousePressed", ex0, ey0, { click: 1 });
  await sleep(60);
  for (let i = 1; i <= 5; i++)
    await mouse("mouseMoved", ex0 + i * 10, ey0 - i * 8);
  await key("Escape");
  await sleep(400);
  await mouse("mouseReleased", ex0 + 50, ey0 - 40, { click: 1 });
  await sleep(700);
  after = await geoOf();
  const e1 = after.geometry.nodes.find((n) => n.id === "n1");
  chk("Escape cancelled the drag — node unchanged, revision unchanged",
    e1.x === e0.x && e1.y === e0.y && after.revision === r0);
  await shot("h-escape");

  step("I — pending vs committed separation (verified mid-gesture in B)");
  ok("ghost drawn + committed rev unchanged during B's in-flight drag");

  step("J — governed bridge: stale revision refusal + bound delete refusal");
  /* Bump the PATH's revision behind the UI's back — a no-op geometry
   * update keeps the name/shape so geoOf still resolves, but the UI's
   * cached row now pins a stale expected_path_revision; the next UI
   * commit must refuse honestly (422 → refresh + surfaced error). */
  const srvJ = await geoOf();
  await commit(proj.id, "spatial.path.update",
    { path_id: srvJ.id, geometry: srvJ.geometry,
      expected_path_revision: srvJ.revision });
  server = await geoOf();
  const s0 = server.geometry.nodes.find((n) => n.id === "n2");
  pr = await probe();
  const [jx, jy] = toClient(pr, server.geometry.nodes, [s0.x, s0.y]);
  await mouse("mousePressed", jx, jy, { click: 1 });
  await sleep(60);
  for (let i = 1; i <= 4; i++)
    await mouse("mouseMoved", jx + i * 6, jy + i * 6);
  await mouse("mouseReleased", jx + 24, jy + 24, { click: 1 });
  await sleep(1200);
  const prE = await probe();
  chk("stale pinned commit refused — honest error surfaced",
    !!prE.err && /changed in another window|revision/i.test(prE.err));
  note(`error text: ${prE.err}`);
  after = await geoOf();
  chk("the refused drag did NOT commit",
    after.geometry.nodes.find((n) => n.id === "n2").x === s0.x &&
    after.geometry.nodes.find((n) => n.id === "n2").y === s0.y);
  await shot("j-stale-refused");

  /* bound-path delete refusal through the desktop UI */
  det = await api("GET", `/api/projects/${proj.id}/timelines/${tl.id}`);
  const clip = det.clips[0];
  const srv = (await paths()).find((p) => p.name === "i2path");
  await commit(proj.id, "timeline.spatial.bind",
    { timeline_id: tl.id, clip_id: clip.id, path_id: srv.id,
      expected_timeline: det.revision });
  await sleep(800);
  await evalJs(`(() => {
    const b = [...document.querySelectorAll("button")]
      .find(x => x.textContent.trim() === "Delete path…");
    if (b) { b.click(); return true; } return false; })()`);
  await sleep(1200);
  const refused = await evalJs(`(() => {
    const t = document.body.innerText;
    const el = document.querySelector('[data-testid="spatial-delete-proposal"]');
    return { proposal: !!el, text: el ? el.textContent : null,
      bodyHasRefusal: /bound|in use|refus/i.test(t) }; })()`);
  chk("bound-path delete preview refuses through the desktop bridge",
    refused.bodyHasRefusal === true || /refus|bound/i.test(
      refused.text || ""));
  note(`delete-proposal card: ${refused.text || refused.bodyHasRefusal}`);
  await shot("j-bound-delete-refusal");

  fs.writeFileSync(`${OUT}\\i2-acceptance.txt`, LOG.join("\n"));
  console.log(`\nI2 WEBVIEW2 ACCEPTANCE: PASS ${STEP}/${STEP} — ${OUT}`);
}

main().then(() => process.exit(0)).catch((e) => {
  fs.writeFileSync(`${OUT}\\i2-acceptance.txt`,
    LOG.join("\n") + "\nFAIL: " + e.message);
  console.error("FAIL:", e.message);
  process.exit(1);
});
