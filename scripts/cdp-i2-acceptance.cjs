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

/* R3 §5B — independent check reporting: each interaction check runs in
 * isolation; an individual failure is recorded and the remaining
 * independent checks still execute. Gesture residue (pressed button,
 * pending draw, ghost) is cleared between checks so one failure can't
 * poison the next. Checks never convert a failure into PASS. */
const RESULTS = [];
const clearGesture = async () => {
  try { await send("Input.dispatchMouseEvent", {
    type: "mouseReleased", x: 2, y: 2, button: "left",
    clickCount: 0, buttons: 0, pointerType: "mouse" }); } catch {}
  try { await send("Input.dispatchKeyEvent", {
    type: "keyDown", key: "Escape", code: "Escape",
    windowsVirtualKeyCode: 27 }); } catch {}
  try { await send("Input.dispatchKeyEvent", {
    type: "keyUp", key: "Escape", code: "Escape",
    windowsVirtualKeyCode: 27 }); } catch {}
};
const runCheck = async (name, fn) => {
  step(name);
  try { await fn(); RESULTS.push([name, "PASS"]); }
  catch (e) {
    ok(`${name} — FAIL: ${e.message}`);
    RESULTS.push([name, "FAIL: " + e.message]);
  } finally {
    /* state hygiene between checks — leftover tool/ghost/selection
     * must not poison the next independent check. */
    await clearGesture();
    try {
      await evalJs(`(() => {
        const b = document.querySelector('[data-testid="tool-select"]');
        if (b) b.click(); return true; })()`);
    } catch {}
    await sleep(450);
    try {
      const st = await evalJs(`(() => {
        const ed = document.querySelector('[data-testid="spatial-editor"]');
        const tpl = document.querySelector('[data-testid="tpl-capture"]');
        const rst = [...document.querySelectorAll("button")]
          .find(b => b.textContent.trim() === "reset…");
        return { edDis: tpl ? tpl.disabled : "absent",
          pageBusy: rst ? rst.disabled : "absent" }; })()`);
      note(`post-check state: editor-dis=${st.edDis} page-busy=${st.pageBusy}`);
    } catch {}
  }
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
/* Real-input sanity: the point we dispatch at must actually land inside
 * the canvas subtree — overlays (prompt bar, inspector) can cover it. */
const onCanvas = (x, y) => evalJs(`(() => {
  const el = document.elementFromPoint(${Math.round(x)}, ${Math.round(y)});
  const cv = document.querySelector('[data-testid="spatial-canvas"]');
  return !!(el && cv && cv.contains(el)); })()`);

/* Solve comp→client for the CURRENT viewport from two rendered nodes
 * + the committed doc positions (linear, aspect-locked). */
/* Node presses use the node's ACTUAL rendered position — exact, no
 * fitting. Arbitrary comp points (marquee corners) use a least-squares
 * similarity fit over all rendered↔doc pairs. */
const nodeClient = (pr, id) =>
  [pr.left + pr.nodes[id].sx, pr.top + pr.nodes[id].sy];
const fitS = (pr, docNodes) => {
  const P = Object.keys(pr.nodes)
    .map((k) => {
      const d = docNodes.find((n) => n.id === k);
      return d ? { rx: pr.nodes[k].sx, ry: pr.nodes[k].sy,
        x: d.x, y: d.y } : null;
    })
    .filter(Boolean);
  let mxr = 0, myr = 0, mx = 0, my = 0;
  for (const p of P) { mxr += p.rx; myr += p.ry; mx += p.x; my += p.y; }
  mxr /= P.length; myr /= P.length; mx /= P.length; my /= P.length;
  let num = 0, den = 0;
  for (const p of P) {
    const dx = p.x - mx, dy = p.y - my;
    num += dx * (p.rx - mxr) + dy * (p.ry - myr);
    den += dx * dx + dy * dy;
  }
  return den ? num / den : 1;
};
const toClient = (pr, docNodes, compPt) => {
  const s = fitS(pr, docNodes);
  const P = Object.keys(pr.nodes)
    .map((k) => {
      const d = docNodes.find((n) => n.id === k);
      return d ? { rx: pr.nodes[k].sx, ry: pr.nodes[k].sy,
        x: d.x, y: d.y } : null;
    })
    .filter(Boolean);
  const ox = P.reduce((a, p) => a + p.rx - p.x * s, 0) / P.length;
  const oy = P.reduce((a, p) => a + p.ry - p.y * s, 0) / P.length;
  return [pr.left + ox + compPt[0] * s, pr.top + oy + compPt[1] * s, s];
};
/* Inverse of the rendered↔doc least-squares fit: client px → comp. */
const toCompPt = (pr, docNodes, clientPt) => {
  const s = fitS(pr, docNodes);
  const P = Object.keys(pr.nodes)
    .map((k) => {
      const d = docNodes.find((n) => n.id === k);
      return d ? { rx: pr.nodes[k].sx, ry: pr.nodes[k].sy,
        x: d.x, y: d.y } : null;
    })
    .filter(Boolean);
  const ox = P.reduce((a, p) => a + p.rx - p.x * s, 0) / P.length;
  const oy = P.reduce((a, p) => a + p.ry - p.y * s, 0) / P.length;
  return [(clientPt[0] - pr.left - ox) / s,
    (clientPt[1] - pr.top - oy) / s];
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
  /* choose the path in the panel's select → the editor mounts. When the
   * clip is BOUND (fixture bind), the select is replaced by binding
   * controls and the bound path's editor mounts by itself. */
  const selMode = await evalJs(`(() => {
    const sel = document.querySelector('[aria-label="Spatial path"]');
    if (!sel) return "bound";
    const opt = [...sel.options].find(o => o.textContent.includes("i2path"));
    if (!opt) return "no-option";
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLSelectElement.prototype, "value").set;
    setter.call(sel, opt.value);
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    return "selected"; })()`);
  note(`path selection: ${selMode}`);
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
  const midG = {}; /* B's mid-gesture evidence — read by check I */

  /* drag helper — press at the node's live screen pos, move in steps,
   * release; returns the committed doc after the gesture. */
  const dragNode = async (id, dxComp, dyComp, opts = {}) => {
    pr = await probe(); server = await geoOf();
    const n = server.geometry.nodes.find((x) => x.id === id);
    const s = fitS(pr, server.geometry.nodes);
    const [cx, cy] = nodeClient(pr, id);
    await mouse("mousePressed", cx, cy, { click: 1 });
    await sleep(80);
    for (let i = 1; i <= 6; i++) {
      await mouse("mouseMoved",
        cx + dxComp * (i / 6) * s, cy + dyComp * (i / 6) * s);
      await sleep(60);
    }
    if (opts.probeMid) {
      const mid = await probe();
      const midDoc = await geoOf();
      note(`mid-gesture: ghost=${mid.ghost} snap-cue=${mid.snap} ` +
        `committed-rev=${midDoc.revision}`);
      if (opts.mid) { opts.mid.midProbe = mid; opts.mid.midRev = midDoc.revision; }
    }
    const [rx, ry] = opts.releaseAt
      ? opts.releaseAt
      : [cx + dxComp * s, cy + dyComp * s];
    await mouse("mouseReleased", rx, ry, { click: 1 });
    await sleep(900);
    return geoOf();
  };

  /* Focused mode (R4): I2_FOCUS=C runs fixture+nav+A+C only —
   * unaffected retained checks are not repeated. */
  const FOCUS = (process.env.I2_FOCUS || "")
    .toUpperCase().split(",").map((s) => s.trim()).filter(Boolean);
  const want = (name) => !FOCUS.length || FOCUS.includes(name);
  if (FOCUS.length) note(`focused execution: ${FOCUS.join("+")} only`);

  if (want("B")) await runCheck("B — node drag commits exactly one governed update", async () => {
  let before = (await geoOf()).geometry.nodes.find((n) => n.id === "n1");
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
  });

  if (want("C")) await runCheck("C — handle drag commits the control point", async () => {
  /* select n2 → its handles render; drag s1.c2. */
  pr = await probe(); server = await geoOf();
  let [hx, hy] = nodeClient(pr, "n2");
  await mouse("mousePressed", hx, hy, { click: 1 });
  await mouse("mouseReleased", hx, hy, { click: 1 });
  let hasHandles = false;
  for (let i = 0; i < 10 && !hasHandles; i++) {
    await sleep(200);
    hasHandles = await evalJs(
      `!!document.querySelector('[data-testid^="handle-"]')`);
  }
  chk("handles render for the selected node", hasHandles);
  server = await geoOf();
  const seg0 = server.geometry.segments[0];
  /* the rendered handle element gives its exact client position. */
  const hpt = await evalJs(`(() => {
    const el = document.querySelector('[data-testid="handle-s1-c2"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const c = document.querySelector('[data-testid="spatial-canvas"]')
      .getBoundingClientRect();
    return [r.left + r.width / 2, r.top + r.height / 2, c.left, c.top];
    })()`);
  chk("s1.c2 handle located in the DOM", !!hpt);
  const [hpx0, hpy0, cvx0, cvy0] = hpt;
  /* Exact before-gesture doc/revision for the preservation asserts. */
  const docBefore = server.geometry;
  const revBefore = server.revision;
  await mouse("mousePressed", hpx0, hpy0, { click: 1 });
  await sleep(80);
  for (let i = 1; i <= 6; i++)
    await mouse("mouseMoved", hpx0 + (i * 9), hpy0 - (i * 6));
  /* Pending gesture must NOT mutate the committed doc. */
  const midC = await probe();
  const midCRev = (await geoOf()).revision;
  chk("pending gesture — ghost drawn, committed doc untouched",
    midC.ghost === true && midCRev === revBefore);
  /* Probe BEFORE release: during a handle drag the rendered nodes are
   * still the committed doc's nodes (ghost only moves handles), under
   * the move-time geom/viewport — the commit's refresh may resize the
   * canvas (note/disclosure reflow), changing fitScale, so a
   * post-commit probe measures the WRONG similarity. This is the
   * pre-release geometry/transformation the directive requires. */
  const prMid = await probe();
  const cvNow = [prMid.left, prMid.top];
  const relPt = [hpx0 + 54 + (cvNow[0] - cvx0),
    hpy0 - 36 + (cvNow[1] - cvy0)];
  await mouse("mouseReleased", relPt[0], relPt[1], { click: 1 });
  await sleep(900);
  after = await geoOf();
  const c2a = after.geometry.segments[0].c2;
  /* ── independent expectation (§5B) ─────────────────────────────
   * Derived WITHOUT the app's toComp: analytically-known fixture doc
   * nodes + DOM-rendered positions → least-squares similarity → comp
   * of the actual dispatched release point → faithful snapPoint
   * replica with the fixture's own comp dims (project width/height)
   * and tolComp = 8px / fitted scale. The app's canvas-status comp is
   * logged for corroboration only — never the correctness oracle. */
  const sFit = fitS(prMid, docBefore.nodes);
  const tolComp = 8 / Math.max(1e-9, sFit);
  const resid = Math.max(...docBefore.nodes.map((n) => {
    const c = toCompPt(prMid, docBefore.nodes,
      [prMid.left + prMid.nodes[n.id].sx,
       prMid.top + prMid.nodes[n.id].sy]);
    return Math.hypot(c[0] - n.x, c[1] - n.y); }));
  const relComp = toCompPt(prMid, docBefore.nodes, relPt);
  const projRow = await api("GET", `/api/projects/${proj.id}`);
  const compW = projRow.width || 1920, compH = projRow.height || 1080;
  /* Faithful copy of pathGeom.snapPoint — node > guide > grid. */
  const legalSnap = (c, nodes, spec, tol) => {
    if (!spec.enabled) return c;
    if (spec.toNodes) {
      for (const n of nodes) {
        if (Math.hypot(n.x - c[0], n.y - c[1]) <= tol)
          return [n.x, n.y];
      }
    }
    if (spec.toGuides) {
      const gx = [0, spec.compW / 2, spec.compW];
      const gy = [0, spec.compH / 2, spec.compH];
      const bx = gx.find((g) => Math.abs(g - c[0]) <= tol);
      const by = gy.find((g) => Math.abs(g - c[1]) <= tol);
      if (bx !== undefined || by !== undefined)
        return [bx ?? c[0], by ?? c[1]];
    }
    if (spec.increment > 0) {
      const sx = Math.round(c[0] / spec.increment) * spec.increment;
      const sy = Math.round(c[1] / spec.increment) * spec.increment;
      if (Math.abs(sx - c[0]) <= tol && Math.abs(sy - c[1]) <= tol)
        return [sx, sy];
    }
    return c;
  };
  const snapSpec = { enabled: true, increment: 10,
    toNodes: true, toGuides: true, compW, compH };
  /* Legal-candidate set: the committed point must equal snapPoint of
   * the app's perceived comp — which my independent derivation
   * approximates within ε (fit + render rounding, observed ~1.6).
   * Every legal output of the snap rules applied to relComp —
   * including ε-margined snap targets — is a candidate; the committed
   * point must land within EPS of at least one. This keeps the
   * expectation independent (derived from DOM+fixture geometry) while
   * tolerating derivation error honestly on unsnapped axes. */
  const EPS = 3.0;
  const cands = [relComp];
  for (const n of docBefore.nodes) {
    if (Math.hypot(n.x - relComp[0], n.y - relComp[1]) <= tolComp + EPS)
      cands.push([n.x, n.y]);
  }
  {
    const gx = [0, compW / 2, compW];
    const gy = [0, compH / 2, compH];
    const bx = gx.find((g) => Math.abs(g - relComp[0]) <= tolComp + EPS);
    const by = gy.find((g) => Math.abs(g - relComp[1]) <= tolComp + EPS);
    if (bx !== undefined || by !== undefined)
      cands.push([bx ?? relComp[0], by ?? relComp[1]]);
  }
  const gsx = Math.round(relComp[0] / 10) * 10;
  const gsy = Math.round(relComp[1] / 10) * 10;
  if (Math.abs(gsx - relComp[0]) <= tolComp + EPS &&
      Math.abs(gsy - relComp[1]) <= tolComp + EPS)
    cands.push([gsx, gsy]);
  const primary = legalSnap(relComp, docBefore.nodes, snapSpec, tolComp);
  /* App-readout corroboration — diagnostic only (§5B: never the sole
   * correctness oracle). A large divergence would itself be evidence
   * of a defective app mapping, so it is measured and reported. */
  const stTxt = await evalJs(
    `(document.querySelector('[data-testid="canvas-status"]')||{})` +
    `.textContent || ""`);
  const cm = stTxt.match(
    /x\s+(-?\d+(?:\.\d+)?)\s*·\s*y\s+(-?\d+(?:\.\d+)?)/);
  const appComp = cm ? [parseFloat(cm[1]), parseFloat(cm[2])] : null;
  const appDelta = appComp
    ? Math.hypot(appComp[0] - relComp[0], appComp[1] - relComp[1])
    : null;
  note(`c2 committed at ${c2a.x.toFixed(1)},${c2a.y.toFixed(1)} ` +
    `· independent: release client ${relPt.map(v => v.toFixed(1))} ` +
    `→ comp ${relComp.map(v => v.toFixed(1))} ` +
    `→ primary ${primary.map(v => v.toFixed(1))} ` +
    `candidates ${cands.map(v => `(${v.map(u => u.toFixed(0))})`)
      .join(" ")} ` +
    `(fit residual ${resid.toFixed(2)}, tolComp ${tolComp.toFixed(1)}, ` +
    `comp ${compW}×${compH}) · app-readout ` +
    `${appComp ? appComp.map(v => v.toFixed(1)) +
      " Δ" + appDelta.toFixed(1) : "??"}`);
  chk("independent expectation: c2 within EPS of a legal snap " +
    "of the derived release comp",
    cands.some((c) =>
      Math.hypot(c2a.x - c[0], c2a.y - c[1]) <= EPS));
  chk("one governed commit — revision bumped exactly once",
    after.revision === revBefore + 1);
  /* preservation: anchors + unrelated geometry byte-identical (corner
   * mode → no opposite-handle adjustment). */
  const sameNodes = after.geometry.nodes.every((n) => {
    const b = docBefore.nodes.find((x) => x.id === n.id);
    return b && b.x === n.x && b.y === n.y; });
  const s1b = after.geometry.segments[0], s2b = after.geometry.segments[1];
  const sameHandles =
    s1b.c1.x === docBefore.segments[0].c1.x &&
    s1b.c1.y === docBefore.segments[0].c1.y &&
    s2b.c1.x === docBefore.segments[1].c1.x &&
    s2b.c1.y === docBefore.segments[1].c1.y &&
    s2b.c2.x === docBefore.segments[1].c2.x &&
    s2b.c2.y === docBefore.segments[1].c2.y;
  chk("anchors + unrelated geometry unchanged", sameNodes && sameHandles);
  await shot("c-handle-drag");
  });

  if (want("D")) await runCheck("D — pointer capture: release OUTSIDE the canvas still commits", async () => {
  before = (await geoOf()).geometry.nodes.find((n) => n.id === "n3");
  pr = await probe(); server = await geoOf();
  const n3 = server.geometry.nodes.find((n) => n.id === "n3");
  const [d3x, d3y] = nodeClient(pr, "n3");
  chk("n3 press point lands inside the canvas", await onCanvas(d3x, d3y));
  await mouse("mousePressed", d3x, d3y, { click: 1 });
  await sleep(80);
  for (let i = 1; i <= 8; i++) {
    /* travel above the canvas' top edge — the element keeps capture. */
    await mouse("mouseMoved", d3x + i * 4, pr.top - 60 - i * 6);
    if (i === 4) {
      const mid = await probe();
      note(`mid-outside-drag: ghost=${mid.ghost} (press @` +
        `${Math.round(d3x)},${Math.round(d3y)})`);
    }
  }
  await mouse("mouseReleased", d3x + 32, pr.top - 108, { click: 1 });
  await sleep(900);
  after = await geoOf();
  const dn3 = after.geometry.nodes.find((n) => n.id === "n3");
  chk("n3 committed a move begun inside + released outside the canvas",
    dn3.y !== n3.y && dn3.x !== n3.x);
  await shot("d-outside-release");
  });

  if (want("E")) await runCheck("E — marquee selects multiple nodes; one drag moves both", async () => {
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
  note(`marquee client box ${Math.round(lo[0])},${Math.round(lo[1])}` +
    `→${Math.round(hi[0])},${Math.round(hi[1])}; n1@` +
    `${JSON.stringify(mq.nodes.n1)} n2@${JSON.stringify(mq.nodes.n2)}`);
  await mouse("mouseReleased", hi[0], hi[1], { click: 1 });
  await sleep(500);
  const selp = await probe();
  chk("marquee selected ≥2 nodes (fill/radius selection marker)",
    selp.selCount >= 2);
  /* drag the now-multi-selected n1 — both nodes must move. */
  pr = await probe(); server = await geoOf();
  const m1 = server.geometry.nodes.find((n) => n.id === "n1");
  const m2 = server.geometry.nodes.find((n) => n.id === "n2");
  const [mx1, my1] = nodeClient(pr, "n1");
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
  });

  if (want("F")) await runCheck("F — pan/zoom changes the view, never the committed doc", async () => {
  server = await geoOf();
  const beforeHash = JSON.stringify(server.geometry);
  pr = await probe();
  const nx0 = pr.nodes.n1.sx;
  /* Real pointer click on Fit-path → setViewport recomputes through
   * the same compToScreen remap the wheel handler drives. */
  const bpt = await evalJs(`(() => {
    const b = document.querySelector('[data-testid="fit-path"]');
    if (!b) return null; b.scrollIntoView({block:"center"});
    const r = b.getBoundingClientRect();
    return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
  chk("fit-path button located", !!bpt);
  if (bpt) {
    await mouse("mousePressed", bpt[0], bpt[1], { click: 1 });
    await mouse("mouseReleased", bpt[0], bpt[1], { click: 1 });
    await sleep(500);
    const pr2 = await probe();
    chk("zoom remap moved node screen position",
      Math.abs(pr2.nodes.n1.sx - nx0) > 0.5);
    /* best-effort real wheel — WebView2 may route it to page scroll;
     * noted, never asserted. */
    await mouse("mouseMoved", pr2.left + pr2.w / 2,
      pr2.top + pr2.h / 2, { buttons: 0 });
    await wheel(pr2.left + pr2.w / 2, pr2.top + pr2.h / 2, -240);
    await sleep(400);
    const prW = await probe();
    note(`wheel best-effort: n1 sx ${prW.nodes.n1.sx}`);
    /* re-scroll the canvas — the wheel may have scrolled the page. */
    await evalJs(`(() => {
      const cv = document.querySelector('[data-testid="spatial-canvas"]');
      if (cv) cv.scrollIntoView({block:"center"}); return true; })()`);
    await sleep(300);
  }
  const pr2 = await probe();
  /* pan tool → drag → nodes shift on screen, doc unchanged. */
  await evalJs(`(() => {
    const b = document.querySelector('[data-testid="tool-pan"]');
    if (b) b.click(); return !!b; })()`);
  await sleep(300);
  chk("pan tool engaged", await evalJs(
    `document.querySelector('[data-testid="tool-pan"]')
      .getAttribute('aria-pressed') === 'true'`));
  const p0 = pr2.nodes.n1.sx, p1 = pr2.nodes.n1.sy;
  const px = pr2.left + pr2.w / 2, py = pr2.top + pr2.h / 2;
  chk("pan press point lands inside the canvas", await onCanvas(px, py));
  await mouse("mousePressed", px, py, { click: 1 });
  await sleep(80);
  for (let i = 1; i <= 5; i++)
    await mouse("mouseMoved", px + i * 8, py + i * 5);
  const midPan = await probe();
  note(`mid-pan n1=${JSON.stringify(midPan.nodes.n1)} ` +
    `marquee=${midPan.marquee} ghost=${midPan.ghost}`);
  await mouse("mouseReleased", px + 40, py + 25, { click: 1 });
  await sleep(600);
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
  });

  if (want("G")) await runCheck("G — snapping: committed coord lands on the 10-unit grid", async () => {
  /* Snap is pointer-based: the pointer must reach a grid INTERSECTION
   * (both axes within tolerance). Press n3 at its rendered centre
   * (pointer comp == node comp), then drag to the client point of a
   * known grid target — the committed node should land ≈ on it. */
  server = await geoOf();
  const g0 = server.geometry.nodes.find((n) => n.id === "n3");
  pr = await probe();
  const gt = [Math.round(g0.x / 10) * 10 + 20,
    Math.round(g0.y / 10) * 10 - 10];
  const [sx0, sy0] = nodeClient(pr, "n3");
  const [tx, ty] = toClient(pr, server.geometry.nodes, gt);
  await mouse("mousePressed", sx0, sy0, { click: 1 });
  await sleep(80);
  for (let i = 1; i <= 5; i++)
    await mouse("mouseMoved",
      sx0 + (tx - sx0) * i / 5, sy0 + (ty - sy0) * i / 5);
  const midG2 = await probe();
  note(`mid-drag snap-cue=${midG2.snap}`);
  await mouse("mouseReleased", tx, ty, { click: 1 });
  await sleep(900);
  after = await geoOf();
  const g1 = after.geometry.nodes.find((n) => n.id === "n3");
  note(`n3 committed at ${g1.x},${g1.y} — snapped target ${gt}`);
  chk("committed point lands on the declared grid increment",
    Math.abs(g1.x - gt[0]) <= 3 && Math.abs(g1.y - gt[1]) <= 3);
  });

  if (want("H")) await runCheck("H — Escape cancels the gesture; nothing commits", async () => {
  server = await geoOf();
  const e0 = server.geometry.nodes.find((n) => n.id === "n1");
  const r0 = server.revision;
  pr = await probe();
  const [ex0, ey0] = nodeClient(pr, "n1");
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
  });

  if (want("I")) await runCheck("I — pending vs committed separation (verified mid-gesture in B)", async () => {
  if (!midG.midProbe || midG.midRev === undefined)
    throw new Error("no mid-gesture evidence — depends on B's probe");
  chk("ghost drawn + committed rev unchanged during B's in-flight drag",
    midG.midProbe.ghost === true && midG.midRev === rev0);
  });

  if (want("J")) await runCheck("J — governed bridge: stale revision refusal + bound delete refusal", async () => {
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
  const [jx, jy] = nodeClient(pr, "n2");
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

  /* bound-path delete refusal through the desktop UI: select → Bind
   * (the UI's own governed commit keeps the page revision current) →
   * Delete path… → preview stages a governed proposal; Cancel closes
   * it without a commit; Apply commits → the governed store refuses
   * honestly (bound to N clips) and the row survives. All through real
   * pointer input on the desktop bridge. */
  const clickBtn = async (label, scopeSel) => {
    const scopeExpr = scopeSel
      ? `document.querySelector(${JSON.stringify(scopeSel)})`
      : "document";
    const pt = await evalJs(`(() => {
      const scope = ${scopeExpr};
      if (!scope) return null;
      const b = [...scope.querySelectorAll("button")]
        .find(x => x.textContent.trim() === ${JSON.stringify(label)});
      if (!b) return null; b.scrollIntoView({block:"center"});
      const r = b.getBoundingClientRect();
      return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    if (!pt) return false;
    await mouse("mousePressed", pt[0], pt[1], { click: 1 });
    await mouse("mouseReleased", pt[0], pt[1], { click: 1 });
    return true;
  };
  const cardUp = async () => {
    for (let i = 0; i < 12; i++) {
      if (await evalJs(
        `!!document.querySelector('[data-testid="spatial-delete-proposal"]')`))
        return true;
      await sleep(250);
    }
    return false;
  };
  chk("Bind (disabled) button located + clicked",
    await clickBtn("Bind (disabled)", null));
  for (let i = 0; i < 12; i++) {
    if (await evalJs(
      `!!document.querySelector('[data-testid="spatial-binding-state"]')`))
      break;
    await sleep(300);
  }
  chk("binding committed — bound state surfaced in the UI",
    await evalJs(
      `!!document.querySelector('[data-testid="spatial-binding-state"]')`));
  await sleep(500);
  chk("Delete path… button located + clicked",
    await clickBtn("Delete path…", null));
  chk("delete preview staged a governed proposal", await cardUp());
  chk("proposal cancel returned to idle (no commit)",
    await clickBtn("Cancel", '[data-testid="spatial-delete-proposal"]') &&
    await (async () => { await sleep(400); return !(await evalJs(
      `!!document.querySelector('[data-testid="spatial-delete-proposal"]')`)); })());
  const srv0 = await geoOf();
  chk("Delete path… re-opened", await clickBtn("Delete path…", null));
  chk("proposal re-staged", await cardUp());
  chk("approved the proposal (Apply delete)",
    await clickBtn("Apply delete",
      '[data-testid="spatial-delete-proposal"]'));
  let refuse = null;
  for (let i = 0; i < 12; i++) {
    await sleep(300);
    refuse = await evalJs(
      `(document.querySelector('[role="alert"]') || {}).textContent || null`);
    if (refuse) break;
  }
  note(`delete refusal surfaced: ${refuse}`);
  chk("bound-path delete refused at governed commit (alert surfaced)",
    !!refuse && /bound|in use|unbind/i.test(refuse));
  const srv1 = await geoOf();
  chk("refused delete kept the path row", !!srv1 && srv1.id === srv0.id);
  await shot("j-bound-delete-refusal");
  });

  /* Independent outcomes — every check reported on its own result;
   * nothing converts an unexecuted or failed check into PASS. */
  LOG.push("", "— INDIVIDUAL CHECK OUTCOMES —");
  console.log("\n— INDIVIDUAL CHECK OUTCOMES —");
  for (const [n, r] of RESULTS) {
    const line = `  ${r === "PASS" ? "PASS" : "FAIL"} ${n}` +
      (r === "PASS" ? "" : ` — ${r.slice(6)}`);
    console.log(line); LOG.push(line);
  }
  const fails = RESULTS.filter((r) => r[1] !== "PASS");
  fs.writeFileSync(`${OUT}\\i2-acceptance.txt`, LOG.join("\n"));
  if (fails.length) {
    console.log(`\nI2 WEBVIEW2 ACCEPTANCE: FAIL ` +
      `${RESULTS.length - fails.length}/${RESULTS.length} — ${OUT}`);
    process.exit(1);
  }
  console.log(`\nI2 WEBVIEW2 ACCEPTANCE: PASS ` +
    `${RESULTS.length}/${RESULTS.length} — ${OUT}`);
}

main().then(() => process.exit(0)).catch((e) => {
  fs.writeFileSync(`${OUT}\\i2-acceptance.txt`,
    LOG.join("\n") + "\nFAIL: " + e.message);
  console.error("FAIL:", e.message);
  process.exit(1);
});
