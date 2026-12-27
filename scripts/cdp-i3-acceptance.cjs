// AVEP-3-I3-QM — actual WebView2 interaction qualification.
// Attaches to a live `tauri dev` WebView2 host (CDP
// --remote-debugging-port) and drives the REAL virtual-camera surface
// through real CDP Input dispatch — no DOM-event simulation, no mocks.
// Synthetic fixture only: a fresh project + a generated tiny mp4 +
// one timeline clip + one governed camera (disabled) + one spatial
// path for the binding check.
// Checks:
//   A. panel mount — library select, 6-param inspector, schematic
//      viewport with frame rect + look-at marker
//   B. pan drag → exactly one governed camera.ops commit; cx/cy move
//      by the independently-derived comp delta; committed doc
//      untouched mid-gesture
//   C. rotate-handle drag → rotation_deg commits (~+90° for a
//      top→right sweep)
//   D. zoom-handle vertical drag commits zoom; wheel accumulates and
//      debounces to ONE commit
//   E. pointer capture — release OUTSIDE the canvas still commits
//   F. inspector — Set commits cam.static; Key commits key.set at the
//      playhead (key badge surfaces)
//   G. Escape cancels a gesture — no commit, honest issue surfaced
//   K. path bind → enable → unbind through the embedded binding
//      controls (spatialbind/v1 reuse)
//   H. governed bridge — stale expected_camera_revision → honest
//      refusal + refresh; the refused drag does not commit
//   I. fallback assignment through the desktop UI + enable → refusal
//      note surfaces (preview/export gate disclosure)
//   J. delete proposal → cancel → restage → Apply refuses while
//      assigned; unassign → Apply → row actually deleted
// Evidence: unique run dir per invocation (P2 — nothing overwrites).
// Usage: node scripts/cdp-i3-acceptance.cjs [PORT] [OUT] [FFMPEG_BIN]
//        I3_FOCUS=B,C runs only the named checks.
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const PORT = process.argv[2] || "9231";
const RUN = `i3run-${Date.now()}`;
const OUT = process.argv[3]
  ? path.join(process.argv[3], RUN)
  : `docs/i3-evidence/${RUN}`;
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

/* Independent check reporting (I2 §5B convention): each interaction
 * check runs in isolation; an individual failure is recorded and the
 * remaining independent checks still execute. Gesture residue is
 * cleared between checks so one failure can't poison the next.
 * Checks never convert a failure into PASS. */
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
    await clearGesture();
    await sleep(450);
    try {
      const st = await evalJs(`(() => ({
        err: (document.querySelector('[data-testid="camera-panel"] [role="alert"]')||{}).textContent || null,
        issue: (document.querySelector('[data-testid="camera-issue"]')||{}).textContent || null }))()`);
      note(`post-check state: err=${st.err} issue=${st.issue}`);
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
    idempotency_key: `i3-${type}-${Date.now()}-${Math.random()}` });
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

/* Page probe — reads the REAL rendered elements: the svg's client
 * rect (for viewBox→client conversion) plus the look-at/rotate/zoom
 * handle positions in BOTH svg viewBox units and client px. */
const PROBE = `(() => {
  const cv = document.querySelector('[data-testid="camera-viewport"] svg');
  if (!cv) return null;
  const r = cv.getBoundingClientRect();
  const look = document.querySelector('[data-testid="camera-lookat"]');
  const rot = document.querySelector('[data-testid="camera-rotate-handle"]');
  const zh = document.querySelector('[data-testid="camera-zoom-handle"]');
  const ctr = (el) => { const b = el.getBoundingClientRect();
    return [b.left + b.width / 2, b.top + b.height / 2]; };
  const readout = (document.querySelector('[data-testid="camera-eval-readout"]') || {}).textContent || "";
  return { left: r.left, top: r.top, w: r.width, h: r.height,
    dpr: window.devicePixelRatio,
    look: look ? ctr(look) : null,
    lookSvg: look ? [+look.getAttribute("cx"), +look.getAttribute("cy")] : null,
    rot: rot ? ctr(rot) : null,
    rotSvg: rot ? [+rot.getAttribute("cx"), +rot.getAttribute("cy")] : null,
    zoomH: zh ? ctr(zh) : null,
    framePts: (document.querySelector('[data-testid="camera-frame-rect"]') || {}).getAttribute
      ? document.querySelector('[data-testid="camera-frame-rect"]').getAttribute("points") : null,
    gesture: /gesture — release to commit/.test(readout),
    readout,
    issue: (document.querySelector('[data-testid="camera-issue"]') || {}).textContent || null,
    err: (document.querySelector('[data-testid="camera-panel"] [role="alert"]') || {}).textContent || null,
    assign: (document.querySelector('[data-testid="camera-assign-state"]') || {}).textContent || "",
    pathState: (document.querySelector('[data-testid="camera-path-state"]') || {}).textContent || null,
    refusal: !!document.querySelector('[data-testid="camera-refusal-note"]') }; })()`;
const probe = () => evalJs(PROBE);
/* The dispatched point must actually land inside the viewport
 * subtree — inspector rows / chips can cover it. */
const onCanvas = (x, y) => evalJs(`(() => {
  const el = document.elementFromPoint(${Math.round(x)}, ${Math.round(y)});
  const cv = document.querySelector('[data-testid="camera-viewport"] svg');
  return !!(el && cv && cv.contains(el)); })()`);

const shot = async (name) => {
  const r = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(`${OUT}\\${name}.png`, Buffer.from(r.data, "base64"));
};

async function main() {
  step("attach — WebView2 CDP + live backend creds from the app");
  await attachWs();
  await send("Network.enable"); await send("Page.enable");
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
  await api("GET", "/api/projects");
  ok(`runtime: WebView2 page on :${PORT}, backend ${API}`);

  step("fixture — project + tiny mp4 + clip + DISABLED camera + path");
  const mp4 = `${OUT}\\i3clip.mp4`;
  execFileSync(`${FFMPEG_BIN}\\ffmpeg.exe`, [
    "-y", "-f", "lavfi", "-i", "color=c=blue:s=320x240:d=1:r=24",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
    "-pix_fmt", "yuv420p", "-shortest", mp4], { stdio: "ignore" });
  const proj = await api("POST", "/api/projects",
    { name: `I3-${Date.now()}` }, 201);
  const ra = await commit(proj.id, "asset.import",
    { source_path: path.resolve(mp4), kind: "video" });
  await waitJob(proj.id, ra.job_id);
  const asset = (await api("GET", `/api/projects/${proj.id}/assets?limit=10`))
    .items[0];
  await commit(proj.id, "timeline.create",
    { name: "I3TL", fps_num: 24, fps_den: 1 });
  const tl = (await api("GET", `/api/projects/${proj.id}/timelines`))
    .find((t) => t.name === "I3TL");
  const v1 = (await api("GET",
    `/api/projects/${proj.id}/timelines/${tl.id}`))
    .tracks.find((t) => t.kind === "video");
  await commit(proj.id, "timeline.clip.place",
    { timeline_id: tl.id, track_id: v1.id, asset_id: asset.id,
      start_frames: 0 });
  /* Fixture camera DISABLED — the enable toggle + refusal disclosure
   * then exercise the honest I5 gate from the UI itself. */
  await commit(proj.id, "camera.create",
    { name: "i3cam", enabled: false });
  /* A library path for the embedded-binding check. */
  const GEO = { version: 1, closed: false, nodes: [
    { id: "n1", x: 400, y: 540 }, { id: "n2", x: 1500, y: 400 }],
    segments: [{ id: "s1", kind: "linear" }] };
  await commit(proj.id, "spatial.path.create",
    { name: "i3path", geometry: GEO });
  const cams = () => api("GET", `/api/projects/${proj.id}/cameras`);
  const camOf = async () =>
    (await cams()).find((c) => c.name === "i3cam");
  const staticOf = async (p) =>
    (await camOf()).spec.channels[p]?.static_value;
  ok(`fixture: project ${proj.id}, clip + camera 'i3cam' (disabled) + path 'i3path'`);

  step("navigate — Animation workspace → I3TL → clip → select camera");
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
    const st = await evalJs(`(() => ({
      has: !!document.querySelector('[data-testid="animation-page"]'),
      tl: [...document.querySelectorAll('[aria-label="Timelines"] button')]
        .map(b => b.textContent) }))()`);
    if (st.has && st.tl.some((x) => x.startsWith("I3TL"))) break;
    await sleep(800);
    if (i === 44) throw new Error("animation workspace never listed I3TL");
  }
  const tlHit = await evalJs(`(() => {
    const bs = [...document.querySelectorAll('[aria-label="Timelines"] button')]
      .filter((x) => x.textContent.startsWith("I3TL"));
    if (bs.length !== 1) return bs.length;
    bs[0].click(); return 1; })()`);
  if (tlHit !== 1) throw new Error(
    `expected exactly one I3TL* timeline button, found ${tlHit}`);
  await sleep(700);
  for (let i = 0; i < 45; i++) {
    const n = await evalJs(`document.querySelectorAll(
      '[data-testid="clip-rail"] button').length`);
    if (n > 0) break;
    await sleep(800);
    if (i === 44) throw new Error("clip rail never populated for I3TL");
  }
  await evalJs(`(() => {
    const rail = document.querySelector('[data-testid="clip-rail"]');
    const b = [...rail.querySelectorAll("button")].pop(); b.click(); return true; })()`);
  await sleep(900);
  /* Select 'i3cam' in the panel's library select — the inspector,
   * viewport and gesture surface mount only for a selected row. */
  const selMode = await evalJs(`(() => {
    const sel = document.querySelector('[aria-label="Camera"]');
    if (!sel) return "no-select";
    const opt = [...sel.options].find(o => o.textContent.includes("i3cam"));
    if (!opt) return "no-option";
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLSelectElement.prototype, "value").set;
    setter.call(sel, opt.value);
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    return "selected"; })()`);
  chk("camera selected in the panel's library select",
    selMode === "selected");
  await sleep(900);
  await evalJs(`(() => {
    const cv = document.querySelector('[data-testid="camera-viewport"] svg');
    if (cv) cv.scrollIntoView({ block: "center" }); return !!cv; })()`);
  await sleep(600);

  /* ── shared context ────────────────────────────────────────── */
  const projRow = await api("GET", `/api/projects/${proj.id}`);
  const compW = projRow.width || 1920, compH = projRow.height || 1080;
  /* The viewport's OWN viewBox math — independently restated here so
   * gesture expectations derive from the fixture + DOM, never from
   * the app's internals (§5B independent expectation). */
  const VW = 460, VH = 300;
  const vscale = Math.min(VW / (compW * 1.35), VH / (compH * 1.35));
  const toClient = (pr, svgX, svgY) =>
    [pr.left + svgX * pr.w / VW, pr.top + svgY * pr.h / VH];
  const compDelta = (pr, dxClient, dyClient) =>
    [dxClient * VW / pr.w / vscale, dyClient * VH / pr.h / vscale];

  let pr = await probe();
  const FOCUS = (process.env.I3_FOCUS || "")
    .toUpperCase().split(",").map((s) => s.trim()).filter(Boolean);
  const want = (name) => !FOCUS.length || FOCUS.includes(name);
  if (FOCUS.length) note(`focused execution: ${FOCUS.join("+")} only`);

  /* waitIdle — the viewport ignores pointerdown while the panel is
   * busy (a commit/refresh in flight). Poll a disabled-bound control
   * until the busy flag clears before dispatching gestures. */
  const waitIdle = async () => {
    for (let i = 0; i < 25; i++) {
      const busy = await evalJs(`(() => {
        const b = document.querySelector(
          '[data-testid="camera-enable-toggle"]');
        return b ? b.disabled : "absent"; })()`);
      if (busy === false) return true;
      await sleep(300);
    }
    return false;
  };
  /* freshCanvas — governed commits reflow the panel (path controls,
   * issues, proposals collapse/grow) and can push the svg's client
   * rect out of the window. Scroll + re-probe before EVERY gesture
   * check so client coordinates are viewport-relative to the live
   * layout, then verify the press point actually hits the canvas. */
  const freshCanvas = async () => {
    await evalJs(`(() => {
      const cv = document.querySelector('[data-testid="camera-viewport"] svg');
      if (cv) cv.scrollIntoView({ block: "center" }); return !!cv; })()`);
    await sleep(350);
    return probe();
  };
  /* clickBtn — real pointer press/release on a labelled button inside
   * a scope (default: the camera panel). */
  const clickBtn = async (label, scopeSel = '[data-testid="camera-panel"]') => {
    const pt = await evalJs(`(() => {
      const scope = document.querySelector(${JSON.stringify(scopeSel)}) || document;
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
  /* setField — set an aria-labelled input's value through the native
   * setter + input event, then click one of its row's buttons. */
  const setField = async (label, value) => {
    const done = await evalJs(`(() => {
      const el = document.querySelector(
        '[data-testid="camera-panel"] input[aria-label=' +
        JSON.stringify(${JSON.stringify(label)}) + ']');
      if (!el) return false;
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, "value").set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return true; })()`);
    return done;
  };
  const rowBtn = async (label, btnText) => {
    const pt = await evalJs(`(() => {
      const el = document.querySelector(
        '[data-testid="camera-inspector"] input[aria-label=' +
        JSON.stringify(${JSON.stringify(label)}) + ']');
      if (!el) return null;
      const b = [...el.parentElement.querySelectorAll("button")]
        .find(x => x.textContent.trim() === ${JSON.stringify(btnText)});
      if (!b) return null; b.scrollIntoView({block:"center"});
      const r = b.getBoundingClientRect();
      return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    if (!pt) return false;
    await mouse("mousePressed", pt[0], pt[1], { click: 1 });
    await mouse("mouseReleased", pt[0], pt[1], { click: 1 });
    return true;
  };
  const selField = async (label, optText) => evalJs(`(() => {
    const sel = document.querySelector(
      '[data-testid="camera-panel"] select[aria-label=' +
      JSON.stringify(${JSON.stringify(label)}) + ']');
    if (!sel) return "no-select";
    const opt = [...sel.options].find(o =>
      o.textContent.includes(${JSON.stringify(optText)}));
    if (!opt) return "no-option";
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLSelectElement.prototype, "value").set;
    setter.call(sel, opt.value);
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    return "selected"; })()`);

  if (want("A")) await runCheck("A — panel mounted: library, 6-param inspector, schematic viewport", async () => {
    chk("camera-panel + viewport + frame rect + look-at rendered",
      !!pr && !!pr.look && !!pr.framePts &&
      await evalJs(
        `!!document.querySelector('[data-testid="camera-panel"]')`));
    const rows = await evalJs(`document.querySelectorAll(
      '[data-testid="camera-inspector"] input[aria-label^="camera "]').length`);
    chk("all six canonical param rows render", rows === 6);
    chk("readout discloses schematic (not rendered output)",
      /schematic — not rendered output/.test(pr.readout));
    chk("neutral identity readout at fixture state",
      /neutral \(identity\)/.test(pr.readout));
    chk("handles located (rotate + zoom)", !!pr.rot && !!pr.zoomH);
    await shot("a-mounted");
  });

  if (want("B")) await runCheck("B — pan drag commits cx/cy once; committed doc untouched mid-gesture", async () => {
    chk("panel idle before the gesture", await waitIdle());
    const srv0 = await camOf();
    const cx0 = srv0.spec.channels.cx?.static_value ?? 0;
    const cy0 = srv0.spec.channels.cy?.static_value ?? 0;
    const rev0 = srv0.revision;
    pr = await freshCanvas();
    /* press at svg (60,250) — clear of look-at (~230,150), rotate
     * handle (~230,116) and zoom handle (~256,150). */
    const [sx, sy] = toClient(pr, 60, 250);
    chk("press point lands inside the viewport", await onCanvas(sx, sy));
    const dSvg = [70, -45]; /* drag vector in viewBox units */
    const [dxC, dyC] = [dSvg[0] * pr.w / VW, dSvg[1] * pr.h / VH];
    await mouse("mousePressed", sx, sy, { click: 1 });
    await sleep(80);
    for (let i = 1; i <= 6; i++) {
      await mouse("mouseMoved", sx + dxC * i / 6, sy + dyC * i / 6);
      await sleep(60);
    }
    const mid = await probe();
    const midSrv = await camOf();
    chk("gesture readout live mid-drag (pending state)",
      mid.gesture === true);
    chk("committed doc untouched mid-gesture (rev still rev0)",
      midSrv.revision === rev0);
    await mouse("mouseReleased", sx + dxC, sy + dyC, { click: 1 });
    await sleep(900);
    const after = await camOf();
    const [dxComp, dyComp] = compDelta(pr, dxC, dyC);
    const cx1 = after.spec.channels.cx?.static_value;
    const cy1 = after.spec.channels.cy?.static_value;
    note(`expected Δcomp ${dxComp.toFixed(1)},${dyComp.toFixed(1)} · ` +
      `committed cx ${cx1} cy ${cy1} (from ${cx0},${cy0})`);
    chk("cx/cy moved by the independently-derived comp delta",
      Math.abs(cx1 - (cx0 + dxComp)) <= 6 &&
      Math.abs(cy1 - (cy0 + dyComp)) <= 6);
    chk("exactly one governed commit", after.revision === rev0 + 1);
    await shot("b-pan-drag");
  });

  if (want("C")) await runCheck("C — rotate-handle sweep commits ~+90° rotation", async () => {
    chk("panel idle before the gesture", await waitIdle());
    const srv0 = await camOf();
    const rev0 = srv0.revision;
    pr = await freshCanvas();
    const [hx, hy] = pr.rot;
    const [lsx, lsy] = pr.lookSvg;
    /* top → right sweep: a0 = -90° → a1 = 0° → +90° about the pivot. */
    const [tx, ty] = toClient(pr, lsx + 34, lsy);
    await mouse("mousePressed", hx, hy, { click: 1 });
    await sleep(80);
    for (let i = 1; i <= 6; i++) {
      await mouse("mouseMoved",
        hx + (tx - hx) * i / 6, hy + (ty - hy) * i / 6);
      await sleep(50);
    }
    await mouse("mouseReleased", tx, ty, { click: 1 });
    await sleep(900);
    const after = await camOf();
    const r1 = after.spec.channels.rotation_deg?.static_value;
    note(`rotation committed at ${r1}° (sweep -90°→0° about look-at)`);
    chk("rotation_deg committed ≈ +90°",
      r1 > 75 && r1 < 105);
    chk("one governed commit", after.revision === rev0 + 1);
    await shot("c-rotate");
  });

  if (want("D")) await runCheck("D — zoom-handle drag commits once; wheel debounces to one commit", async () => {
    chk("panel idle before the gesture", await waitIdle());
    const srv0 = await camOf();
    const z0 = srv0.spec.channels.zoom?.static_value ?? 1;
    const rev0 = srv0.revision;
    pr = await freshCanvas();
    const [zx, zy] = pr.zoomH;
    /* vertical drag UP = zoom in (dy svg negative → factor > 1). */
    const dyClient = -50 * pr.h / VH;
    await mouse("mousePressed", zx, zy, { click: 1 });
    await sleep(80);
    for (let i = 1; i <= 5; i++)
      await mouse("mouseMoved", zx, zy + dyClient * i / 5);
    await mouse("mouseReleased", zx, zy + dyClient, { click: 1 });
    await sleep(900);
    const afterD = await camOf();
    const z1 = afterD.spec.channels.zoom?.static_value;
    note(`zoom-handle: ${z0} → ${z1} (rev ${rev0}→${afterD.revision})`);
    chk("vertical drag committed a zoom-in",
      z1 > z0 && z1 <= 8);
    chk("one governed commit", afterD.revision === rev0 + 1);
    /* wheel — two ticks, ONE debounced commit after the settle. */
    pr = await probe();
    const wx = pr.left + pr.w / 2, wy = pr.top + pr.h / 2;
    await mouse("mouseMoved", wx, wy, { buttons: 0 });
    await wheel(wx, wy, -120);
    await sleep(120);
    await wheel(wx, wy, -120);
    await sleep(700); /* past the 350 ms settle */
    const afterW = await camOf();
    const z2 = afterW.spec.channels.zoom?.static_value;
    note(`wheel: ${z1} → ${z2} (rev ${afterD.revision}→${afterW.revision})`);
    chk("wheel zoom committed once after the debounce",
      afterW.revision === afterD.revision + 1 && z2 > z1);
    await shot("d-zoom");
  });

  if (want("E")) await runCheck("E — pointer capture: release OUTSIDE the canvas still commits", async () => {
    const srv0 = await camOf();
    const cx0 = srv0.spec.channels.cx?.static_value ?? 0;
    const cy0 = srv0.spec.channels.cy?.static_value ?? 0;
    const rev0 = srv0.revision;
    pr = await freshCanvas();
    /* pick the first candidate point actually inside the canvas —
     * report what elementFromPoint sees when a candidate is covered. */
    chk("panel idle before the gesture", await waitIdle());
    let sx = 0, sy = 0, inside = false;
    for (const cand of [[60, 250], [380, 270], [60, 60]]) {
      [sx, sy] = toClient(pr, cand[0], cand[1]);
      inside = await onCanvas(sx, sy);
      if (inside) break;
      const hit = await evalJs(`(() => {
        const el = document.elementFromPoint(${Math.round(sx)}, ${Math.round(sy)});
        return el ? el.tagName + "/" +
          (el.dataset && el.dataset.testid || el.className) : "null"; })()`);
      note(`candidate svg ${cand} covered by: ${hit}`);
    }
    chk("press point inside the canvas", inside);
    await mouse("mousePressed", sx, sy, { click: 1 });
    await sleep(80);
    for (let i = 1; i <= 8; i++)
      await mouse("mouseMoved", sx + i * 4, pr.top - 60 - i * 6);
    await mouse("mouseReleased", sx + 32, pr.top - 108, { click: 1 });
    await sleep(900);
    const after = await camOf();
    const cx1 = after.spec.channels.cx?.static_value;
    const cy1 = after.spec.channels.cy?.static_value;
    chk("drag begun inside + released outside still committed",
      (cx1 !== cx0 || cy1 !== cy0) && after.revision === rev0 + 1);
    await shot("e-outside-release");
  });

  if (want("F")) await runCheck("F — inspector: Set commits cam.static; Key commits key.set at the playhead", async () => {
    const srv0 = await camOf();
    const rev0 = srv0.revision;
    chk("anchor_x field accepts a value",
      await setField("camera anchor_x", "12"));
    chk("Set button clicked", await rowBtn("camera anchor_x", "Set"));
    await sleep(1000);
    const afterS = await camOf();
    chk("cam.static committed anchor_x=12",
      afterS.spec.channels.anchor_x?.static_value === 12 &&
      afterS.revision === rev0 + 1);
    chk("anchor_y field accepts a value",
      await setField("camera anchor_y", "-9"));
    chk("Key button clicked", await rowBtn("camera anchor_y", "Key"));
    await sleep(1000);
    const afterK = await camOf();
    const keys = afterK.spec.channels.anchor_y?.keys ?? [];
    chk("key.set committed — one key on anchor_y",
      keys.length === 1 && afterK.revision === afterS.revision + 1);
    const badge = await evalJs(
      `(document.querySelector('[data-testid="camera-inspector"]')||{})` +
      `.textContent.includes('◆')`);
    chk("key badge surfaces on the keyed row", badge === true);
    await shot("f-inspector");
  });

  if (want("G")) await runCheck("G — Escape cancels the gesture; nothing commits", async () => {
    chk("panel idle before the gesture", await waitIdle());
    const srv0 = await camOf();
    const cx0 = srv0.spec.channels.cx?.static_value ?? 0;
    const rev0 = srv0.revision;
    pr = await freshCanvas();
    const [sx, sy] = toClient(pr, 80, 60);
    chk("press point lands inside the canvas", await onCanvas(sx, sy));
    await mouse("mousePressed", sx, sy, { click: 1 });
    await sleep(60);
    for (let i = 1; i <= 5; i++)
      await mouse("mouseMoved", sx + i * 8, sy + i * 6);
    /* SVG must hold keyboard focus for Escape — the press grants it. */
    await key("Escape");
    await sleep(400);
    await mouse("mouseReleased", sx + 40, sy + 30, { click: 1 });
    await sleep(700);
    const after = await camOf();
    const prG = await probe();
    chk("Escape cancelled — cx unchanged, revision unchanged",
      (after.spec.channels.cx?.static_value ?? 0) === cx0 &&
      after.revision === rev0);
    chk("honest cancellation surfaced",
      !!prG.issue && /cancelled/i.test(prG.issue));
    await shot("g-escape");
  });

  if (want("K")) await runCheck("K — path bind → enable → unbind through the embedded controls", async () => {
    chk("path select lists i3path",
      await selField("Camera motion path", "i3path") === "selected");
    await sleep(300);
    chk("Bind path (disabled) clicked",
      await clickBtn("Bind path (disabled)"));
    /* poll — the path.bind commit + panel refresh can outlast a
     * fixed sleep. */
    let p = await probe();
    for (let i = 0; i < 20 && !(p.pathState && /i3path/.test(p.pathState)); i++) {
      await sleep(400);
      p = await probe();
    }
    note(`pathState after bind: ${p.pathState}`);
    chk("binding staged disabled — state discloses path + mode",
      !!p.pathState && /i3path/.test(p.pathState) &&
      /disabled/.test(p.pathState));
    let srv = await camOf();
    chk("spec embeds a disabled spatialbind/v1 doc",
      srv.spec.path && srv.spec.path.enabled === false &&
      srv.spec.path.mode === "parametric");
    chk("Enable path clicked", await clickBtn("Enable path"));
    for (let i = 0; i < 20; i++) {
      await sleep(400);
      srv = await camOf();
      if (srv && srv.spec.path && srv.spec.path.enabled === true) break;
    }
    chk("path.enable committed",
      !!srv && srv.spec.path && srv.spec.path.enabled === true);
    p = await probe();
    chk("UI discloses enabled binding", /enabled/.test(p.pathState || ""));
    chk("Unbind clicked", await clickBtn("Unbind"));
    for (let i = 0; i < 20; i++) {
      await sleep(400);
      srv = await camOf();
      if (srv && srv.spec.path == null) break;
    }
    chk("binding removed — spec.path null, path row kept",
      srv.spec.path == null &&
      (await api("GET", `/api/projects/${proj.id}/spatial-paths`))
        .some((x) => x.name === "i3path"));
    await shot("k-path-lifecycle");
  });

  if (want("H")) await runCheck("H — governed bridge: stale pinned revision refuses honestly", async () => {
    /* Bump the camera revision behind the UI's back — the panel's
     * cached row now pins a stale expected_camera_revision; the next
     * UI gesture must refuse honestly (422 → surfaced error + the
     * panel refreshes its pin). */
    chk("panel idle before the stale-pin bump", await waitIdle());
    const srvJ = await camOf();
    const cy0 = srvJ.spec.channels.cy?.static_value ?? 0;
    await commit(proj.id, "camera.ops",
      { camera_id: srvJ.id,
        operations: [{ op: "cam.static", param: "cy", value: cy0 + 7 }],
        expected_camera_revision: srvJ.revision });
    const bumped = await camOf();
    pr = await freshCanvas();
    const [sx, sy] = toClient(pr, 60, 250);
    chk("press point lands inside the canvas", await onCanvas(sx, sy));
    await mouse("mousePressed", sx, sy, { click: 1 });
    await sleep(60);
    for (let i = 1; i <= 4; i++)
      await mouse("mouseMoved", sx + i * 6, sy + i * 6);
    const midH = await probe();
    chk("gesture actually engaged mid-drag", midH.gesture === true);
    await mouse("mouseReleased", sx + 24, sy + 24, { click: 1 });
    /* poll — the refusal alert renders after the commit round-trip. */
    let prE = await probe();
    for (let i = 0; i < 16 && !prE.err; i++) {
      await sleep(300);
      prE = await probe();
    }
    chk("stale pinned commit refused — honest error surfaced",
      !!prE.err && /revision|conflict|refresh/i.test(prE.err));
    note(`error text: ${prE.err}`);
    const after = await camOf();
    chk("the refused drag did NOT commit",
      (after.spec.channels.cy?.static_value ?? 0) === cy0 + 7 &&
      after.revision === bumped.revision);
    /* recovery: the panel re-synced its pin — a fresh gesture commits
     * again on the bumped revision. */
    chk("panel idle before the recovery gesture", await waitIdle());
    pr = await freshCanvas();
    const [rx, ry] = toClient(pr, 200, 250);
    chk("recovery press point lands inside the canvas",
      await onCanvas(rx, ry));
    await mouse("mousePressed", rx, ry, { click: 1 });
    await sleep(60);
    for (let i = 1; i <= 4; i++)
      await mouse("mouseMoved", rx - i * 4, ry - i * 4);
    await mouse("mouseReleased", rx - 16, ry - 16, { click: 1 });
    await sleep(1000);
    const recovered = await camOf();
    chk("panel re-synced — post-refusal gesture commits",
      recovered.revision === bumped.revision + 1);
    await shot("h-stale-refused");
  });

  if (want("I")) await runCheck("I — fallback assignment + enable through the desktop UI", async () => {
    chk("panel idle before assignment", await waitIdle());
    chk("Set fallback button clicked", await clickBtn("Set fallback"));
    await sleep(1200);
    const p = await probe();
    chk("assign-state names the fallback camera",
      /fallback: i3cam/.test(p.assign));
    chk("panel idle before enable", await waitIdle());
    const det = await api("GET",
      `/api/projects/${proj.id}/timelines/${tl.id}`);
    const cc = det.clips[det.clips.length - 1].camera;
    /* clip_camera contract: fallback resolution reports
     * source="timeline" (the chip renders it as 'fallback'). */
    chk("clip resolves the fallback camera (source=timeline)",
      cc && cc.source === "timeline" && cc.camera &&
      cc.camera.name === "i3cam");
    chk("enable toggle clicked", await clickBtn("Enable"));
    await sleep(1000);
    const p2 = await probe();
    const srv = await camOf();
    chk("enable committed + refusal disclosure surfaces",
      srv.enabled === true && p2.refusal === true);
    await shot("i-assign-enable");
  });

  if (want("J")) await runCheck("J — delete proposal lifecycle: cancel, restage, assigned refusal, unassign, apply", async () => {
    chk("panel idle before delete flow", await waitIdle());
    const cardUp = async () => {
      for (let i = 0; i < 12; i++) {
        if (await evalJs(
          `!!document.querySelector('[data-testid="camera-delete-proposal"]')`))
          return true;
        await sleep(250);
      }
      return false;
    };
    chk("Delete… clicked", await clickBtn("Delete…"));
    chk("delete preview staged a governed proposal", await cardUp());
    chk("Cancel returned to idle (no commit)",
      await clickBtn("Cancel", '[data-testid="camera-delete-proposal"]') &&
      await (async () => { await sleep(400); return !(await evalJs(
        `!!document.querySelector('[data-testid="camera-delete-proposal"]')`)); })());
    const srv0 = await camOf();
    chk("Delete… re-opened", await clickBtn("Delete…"));
    chk("proposal re-staged", await cardUp());
    chk("Apply delete clicked",
      await clickBtn("Apply delete",
        '[data-testid="camera-delete-proposal"]'));
    let refuse = null;
    for (let i = 0; i < 12; i++) {
      await sleep(300);
      refuse = await evalJs(
        `(document.querySelector('[data-testid="camera-panel"] [role="alert"]')` +
        ` || {}).textContent || null`);
      if (refuse) break;
    }
    note(`delete refusal surfaced: ${refuse}`);
    chk("assigned-camera delete refused at governed commit",
      !!refuse && /assigned|unassign/i.test(refuse));
    const srv1 = await camOf();
    chk("refused delete kept the camera row",
      !!srv1 && srv1.id === srv0.id);
    /* unassign via the UI, then the same delete applies. */
    chk("panel idle before unassign", await waitIdle());
    chk("Clear fallback clicked", await clickBtn("Clear fallback"));
    let p = await probe();
    for (let i = 0; i < 16 && !/fallback: —/.test(p.assign); i++) {
      await sleep(300);
      p = await probe();
    }
    chk("fallback cleared", /fallback: —/.test(p.assign));
    chk("panel idle before re-delete", await waitIdle());
    chk("Delete… opened for the unassigned camera",
      await clickBtn("Delete…"));
    chk("proposal staged", await cardUp());
    chk("Apply delete clicked",
      await clickBtn("Apply delete",
        '[data-testid="camera-delete-proposal"]'));
    await sleep(1200);
    chk("camera row actually deleted",
      !(await cams()).some((c) => c.name === "i3cam"));
    await shot("j-delete-lifecycle");
  });

  /* Independent outcomes — every check reported on its own result. */
  LOG.push("", "— INDIVIDUAL CHECK OUTCOMES —");
  console.log("\n— INDIVIDUAL CHECK OUTCOMES —");
  for (const [n, r] of RESULTS) {
    const line = `  ${r === "PASS" ? "PASS" : "FAIL"} ${n}` +
      (r === "PASS" ? "" : ` — ${r.slice(6)}`);
    console.log(line); LOG.push(line);
  }
  const fails = RESULTS.filter((r) => r[1] !== "PASS");
  fs.writeFileSync(`${OUT}\\i3-acceptance.txt`, LOG.join("\n"));
  if (fails.length) {
    console.log(`\nI3 WEBVIEW2 ACCEPTANCE: FAIL ` +
      `${RESULTS.length - fails.length}/${RESULTS.length} — ${OUT}`);
    process.exit(1);
  }
  console.log(`\nI3 WEBVIEW2 ACCEPTANCE: PASS ` +
    `${RESULTS.length}/${RESULTS.length} — ${OUT}`);
}

main().then(() => process.exit(0)).catch((e) => {
  fs.writeFileSync(`${OUT}\\i3-acceptance.txt`,
    LOG.join("\n") + "\nFAIL: " + e.message);
  console.error("FAIL:", e.message);
  process.exit(1);
});
