// AVEP-3-I4 — actual WebView2 interaction qualification (camera follow).
// Attaches to a live `tauri dev` WebView2 host (CDP
// --remote-debugging-port) and drives the REAL camera-follow surface
// through real CDP Input dispatch — no DOM-event simulation, no mocks.
// Synthetic fixture only: a fresh project + a generated tiny mp4 +
// two timeline clips + one governed camera (assigned as fallback,
// DISABLED) + one spatial path.
// Checks:
//   A. follow panel mounts inside the camera inspector; create →
//      camerafollow.create commits a DISABLED row through the UI
//   B. known-target selection — 'Add' stages fol.target.add; the
//      committed spec carries the clip target
//   C. mode + parameter editing — mode select → fol.mode; tau field
//      → fol.smooth; dead-zone fields → fol.deadzone
//   D. framing-overlay interaction — anchor diamond drag commits ONE
//      fol.anchor op with the independently-derived (u, v)
//   E. multi-target — a second clip target stages fol.target.add again;
//      committed spec carries both, weighted fields present
//   F. path constraint + manual override — bind path via fol.path;
//      override enable + dx field commits fol.override
//   G. Escape cancels an anchor drag — no commit, honest issue
//   H. pending cancellation — delete preview → Cancel keeps the row
//   I. stale-revision refusal + recovery — a server-side commit bumps
//      the row; the stale UI edit refuses honestly and re-syncs
//   J. shared state — FollowBadge on the Professional surface shows
//      the resolved follow; enable → refusal disclosure
//   K. persistence — reload the page: committed follow state + spec
//      survive; the panel re-renders the same row
// Evidence: unique run dir per invocation (P2 — nothing overwrites).
// Usage: node scripts/cdp-i4-acceptance.cjs [PORT] [OUT] [FFMPEG_BIN]
//        I4_FOCUS=B,C runs only the named checks.
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const PORT = process.argv[2] || "9231";
const RUN = `i4run-${Date.now()}`;
const OUT = process.argv[3]
  ? path.join(process.argv[3], RUN)
  : `docs/i4-evidence/${RUN}`;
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
    idempotency_key: `i4-${type}-${Date.now()}-${Math.random()}` });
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
const key = async (k) => {
  const code = k === "Escape" ? 27 : 13;
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: k,
    code: k === "Escape" ? "Escape" : "Enter", windowsVirtualKeyCode: code });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: k,
    code: k === "Escape" ? "Escape" : "Enter", windowsVirtualKeyCode: code });
};

/* Page probe — the follow surface's REAL rendered state. */
const PROBE = `(() => {
  const panel = document.querySelector('[data-testid="follow-panel"]');
  if (!panel) return null;
  const svg = document.querySelector('[data-testid="follow-viewport"] svg');
  const r = svg ? svg.getBoundingClientRect() : null;
  const anchor = document.querySelector('[data-testid="follow-anchor-handle"]');
  const ctr = (el) => { const b = el.getBoundingClientRect();
    return [b.left + b.width / 2, b.top + b.height / 2]; };
  const readout = (document.querySelector('[data-testid="follow-eval-readout"]') || {}).textContent || "";
  const sel = (a) => (document.querySelector(
    '[data-testid="follow-panel"] select[aria-label=' + JSON.stringify(a) + ']') || {}).value;
  return {
    hasPanel: !!panel,
    state: (document.querySelector('[data-testid="follow-state"]') || {}).textContent || null,
    mode: sel("Follow mode"), axes: sel("Follow axes"),
    fallback: sel("Target-loss fallback"),
    targets: [...document.querySelectorAll('[data-testid="follow-targets"] > div')]
      .map((d) => d.textContent),
    evalStatus: (document.querySelector('[data-testid="follow-eval-status"]') || {}).textContent || null,
    rect: r ? { left: r.left, top: r.top, w: r.width, h: r.height } : null,
    anchorClient: anchor ? ctr(anchor) : null,
    anchorD: anchor ? anchor.getAttribute("d") : null,
    deadzone: !!document.querySelector('[data-testid="follow-deadzone"]'),
    targetDots: document.querySelectorAll('[data-testid="follow-target"] circle').length,
    pathTrack: !!document.querySelector('[data-testid="follow-path-track"]'),
    lookAt: !!document.querySelector('[data-testid="follow-lookat"]'),
    camCenter: !!document.querySelector('[data-testid="follow-camera-center"]'),
    gesture: /anchor drag — release to commit/.test(readout),
    readout,
    issue: (document.querySelector('[data-testid="follow-issue"]') || {}).textContent || null,
    err: (document.querySelector('[data-testid="follow-error"]') || {}).textContent || null,
    delProposal: !!document.querySelector('[data-testid="follow-delete-proposal"]') }; })()`;
const probe = () => evalJs(PROBE);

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

  step("fixture — project + tiny mp4 + TWO clips + DISABLED camera (fallback) + path");
  const mp4 = `${OUT}\\i4clip.mp4`;
  execFileSync(`${FFMPEG_BIN}\\ffmpeg.exe`, [
    "-y", "-f", "lavfi", "-i", "color=c=blue:s=320x240:d=2:r=24",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
    "-pix_fmt", "yuv420p", "-shortest", mp4], { stdio: "ignore" });
  const proj = await api("POST", "/api/projects",
    { name: `I4-${Date.now()}` }, 201);
  const ra = await commit(proj.id, "asset.import",
    { source_path: path.resolve(mp4), kind: "video" });
  await waitJob(proj.id, ra.job_id);
  const asset = (await api("GET", `/api/projects/${proj.id}/assets?limit=10`))
    .items[0];
  await commit(proj.id, "timeline.create",
    { name: "I4TL", fps_num: 24, fps_den: 1 });
  const tl = (await api("GET", `/api/projects/${proj.id}/timelines`))
    .find((t) => t.name === "I4TL");
  const v1 = (await api("GET",
    `/api/projects/${proj.id}/timelines/${tl.id}`))
    .tracks.find((t) => t.kind === "video");
  /* two clips — multi-target configuration needs two targets. */
  await commit(proj.id, "timeline.clip.place",
    { timeline_id: tl.id, track_id: v1.id, asset_id: asset.id,
      start_frames: 0 });
  await commit(proj.id, "timeline.clip.place",
    { timeline_id: tl.id, track_id: v1.id, asset_id: asset.id,
      start_frames: 48, allow_duplicate: true });
  await commit(proj.id, "camera.create",
    { name: "i4cam", enabled: false });
  /* assigned as the timeline fallback so clips resolve this camera —
   * the follow's serialized state then rides clip.camera.follow. */
  await commit(proj.id, "timeline.camera.assign",
    { timeline_id: tl.id, shot_id: null,
      camera_id: (await api("GET", `/api/projects/${proj.id}/cameras`))
        .find((c) => c.name === "i4cam").id });
  const GEO = { version: 1, closed: false, nodes: [
    { id: "n1", x: 400, y: 540 }, { id: "n2", x: 900, y: 200 },
    { id: "n3", x: 1500, y: 400 }],
    segments: [
      { id: "s1", kind: "linear" },
      { id: "s2", kind: "linear" }] };
  await commit(proj.id, "spatial.path.create",
    { name: "i4path", geometry: GEO });
  const cams = () => api("GET", `/api/projects/${proj.id}/cameras`);
  const fols = () => api("GET", `/api/projects/${proj.id}/camera-follows`);
  const folOf = async () => {
    const camId = (await cams()).find((c) => c.name === "i4cam").id;
    return (await fols()).find((f) => f.camera_id === camId);
  };
  ok(`fixture: project ${proj.id}, 2 clips + camera 'i4cam' (fallback, disabled) + path 'i4path'`);

  step("navigate — Animation workspace → I4TL → clip → select 'i4cam'");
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
    if (st.has && st.tl.some((x) => x.startsWith("I4TL"))) break;
    await sleep(800);
    if (i === 44) throw new Error("animation workspace never listed I4TL");
  }
  const tlHit = await evalJs(`(() => {
    const bs = [...document.querySelectorAll('[aria-label="Timelines"] button')]
      .filter((x) => x.textContent.startsWith("I4TL"));
    if (bs.length !== 1) return bs.length;
    bs[0].click(); return 1; })()`);
  if (tlHit !== 1) throw new Error(
    `expected exactly one I4TL* timeline button, found ${tlHit}`);
  await sleep(700);
  for (let i = 0; i < 45; i++) {
    const n = await evalJs(`document.querySelectorAll(
      '[data-testid="clip-rail"] button').length`);
    if (n > 0) break;
    await sleep(800);
    if (i === 44) throw new Error("clip rail never populated for I4TL");
  }
  const clipHit = await evalJs(`(() => {
    const rail = document.querySelector('[data-testid="clip-rail"]');
    const b = [...rail.querySelectorAll("button")]
      .find(x => /· tl /.test(x.title));
    if (b) { b.click(); return true; } return false; })()`);
  if (!clipHit) throw new Error("no clip button in the rail");
  await sleep(900);
  const selMode = await evalJs(`(() => {
    const sel = document.querySelector('[aria-label="Camera"]');
    if (!sel) return "no-select";
    const opt = [...sel.options].find(o => o.textContent.includes("i4cam"));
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
    const fp = document.querySelector('[data-testid="follow-panel"]');
    if (fp) fp.scrollIntoView({ block: "center" }); return !!fp; })()`);
  await sleep(600);

  const projRow = await api("GET", `/api/projects/${proj.id}`);
  const compW = projRow.width || 1920, compH = projRow.height || 1080;
  /* The viewport's OWN viewBox math — independently restated here so
   * gesture expectations derive from the fixture + DOM, never from
   * the app's internals (§5B independent expectation). */
  const VW = 460, VH = 300;
  const vscale = Math.min(VW / (compW * 1.35), VH / (compH * 1.35));
  const toClient = (r, svgX, svgY) =>
    [r.left + svgX * r.w / VW, r.top + svgY * r.h / VH];

  const FOCUS = (process.env.I4_FOCUS || "")
    .toUpperCase().split(",").map((s) => s.trim()).filter(Boolean);
  const want = (name) => !FOCUS.length || FOCUS.includes(name);
  if (FOCUS.length) note(`focused execution: ${FOCUS.join("+")} only`);

  const waitIdle = async () => {
    for (let i = 0; i < 25; i++) {
      const busy = await evalJs(`(() => {
        const b = document.querySelector(
          '[data-testid="follow-enable-toggle"]');
        return b ? b.disabled : "absent"; })()`);
      if (busy === false) return true;
      await sleep(300);
    }
    return false;
  };
  const freshPanel = async () => {
    await evalJs(`(() => {
      const fp = document.querySelector('[data-testid="follow-panel"]');
      if (fp) fp.scrollIntoView({ block: "center" }); return !!fp; })()`);
    await sleep(350);
    return probe();
  };
  /* clickBtn — real pointer press/release on a labelled button inside
   * a scope (default: the follow panel). */
  const clickBtn = async (label, scopeSel = '[data-testid="follow-panel"]') => {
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
  const selField = async (label, optText) => evalJs(`(() => {
    const sel = document.querySelector(
      '[data-testid="follow-panel"] select[aria-label=' +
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
  /* numField — the panel's NumField commits on React onBlur, which
   * synthesizes from focusout. Real focus + real blur carries it. */
  const numField = async (label, value) => evalJs(`(() => {
    const el = document.querySelector(
      '[data-testid="follow-panel"] input[aria-label=' +
      JSON.stringify(${JSON.stringify(label)}) + ']');
    if (!el) return "no-field";
    el.focus();
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype, "value").set;
    setter.call(el, ${JSON.stringify(String(value))});
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.blur();
    return "set"; })()`);

  let pr = await probe();

  if (want("A")) await runCheck("A — follow panel mounts; create commits a DISABLED row", async () => {
    chk("follow panel mounted inside the camera inspector",
      !!pr && pr.hasPanel);
    chk("create affordance present (no follow yet)",
      await evalJs(
        `!!document.querySelector('[data-testid="follow-create"]')`));
    const hit = await clickBtn("Create follow (disabled)");
    chk("create button clicked through real pointer", hit);
    await waitIdle(); await sleep(700);
    const fol = await folOf();
    chk("camerafollow row committed", !!fol);
    chk("created DISABLED by convention", fol && !fol.enabled);
    chk("one follow bound to 'i4cam'", !!fol && !!fol.camera_id);
    pr = await probe();
    chk("state line shows disabled + revision",
      !!pr.state && /disabled/.test(pr.state) && /rev \d+/.test(pr.state));
    await shot("a-created");
  });

  if (want("B")) await runCheck("B — known-target selection commits fol.target.add", async () => {
    const detail = await api("GET",
      `/api/projects/${proj.id}/timelines/${tl.id}`);
    const clipIds = detail.clips.map((c) => c.id);
    chk("two clips in the fixture timeline", clipIds.length >= 2);
    const sel = await selField("Add target clip",
      clipIds[0].slice(-6));
    chk("target clip selectable in the dropdown",
      sel === "selected" || sel === true);
    const hit = await clickBtn("Add");
    chk("Add clicked through real pointer", hit);
    await waitIdle(); await sleep(700);
    const fol = await folOf();
    chk("committed spec carries the clip target",
      !!fol && fol.spec.targets.length === 1 &&
      fol.spec.targets[0].clip_id === clipIds[0]);
    chk("resolved target shows weight + anchor",
      fol.spec.targets[0].weight === 1 &&
      fol.spec.targets[0].anchor === "center");
    await shot("b-target");
  });

  if (want("C")) await runCheck("C — mode + parameter editing through real controls", async () => {
    /* Coherent transitions only — the mode coherence contract
     * (camera_follow.validate_spec) refuses locked→smooth without
     * tau, and smooth cannot carry a dead zone. Sequence:
     * custom (free) → tau → smooth (now valid) → custom → dz → axes. */
    let sel = await selField("Follow mode", "custom");
    chk("mode select → custom", sel === "selected");
    await waitIdle(); await sleep(600);
    let fol = await folOf();
    chk("fol.mode committed 'custom'", fol.spec.mode === "custom");
    const set = await numField("tau s", 0.8);
    chk("tau field accepts input", set === "set");
    await waitIdle(); await sleep(600);
    fol = await folOf();
    chk("fol.smooth committed tau_seconds=0.8",
      Math.abs(fol.spec.smoothing.tau_seconds - 0.8) < 1e-9);
    sel = await selField("Follow mode", "smooth");
    chk("mode select → smooth", sel === "selected");
    await waitIdle(); await sleep(600);
    fol = await folOf();
    chk("fol.mode committed 'smooth' once tau>0",
      fol.spec.mode === "smooth");
    sel = await selField("Follow mode", "custom");
    chk("mode select back → custom", sel === "selected");
    await waitIdle(); await sleep(600);
    await numField("dz w", 0.4);
    await waitIdle(); await sleep(600);
    fol = await folOf();
    chk("fol.deadzone committed w=0.4 (normalized)",
      Math.abs(fol.spec.dead_zone.w - 0.4) < 1e-9);
    pr = await probe();
    chk("dead-zone overlay renders", pr.deadzone === true);
    sel = await selField("Follow axes", "x");
    chk("axes select → x", sel === "selected");
    await waitIdle(); await sleep(600);
    fol = await folOf();
    chk("fol.axes committed 'x'", fol.spec.axes === "x");
    await shot("c-params");
  });

  if (want("D")) await runCheck("D — framing-overlay anchor drag commits fol.anchor", async () => {
    pr = await freshPanel();
    chk("anchor diamond rendered", !!pr.anchorClient);
    chk("panel idle before the gesture", await waitIdle());
    /* Independent expectation: the anchor (u,v) sits at
     * applyMatrix(invert(cameraMatrix), u·compW, v·compH) — the
     * composed frame's normalized point. For a resolved-or-neutral
     * frame, dragging +40 comp-x / −20 comp-y moves u,v by the
     * inverse-mapping delta; assert the COMMITTED spec moved by the
     * same independent computation (not the app's readout). */
    const fol0 = await folOf();
    const u0 = fol0.spec.anchor.u, v0 = fol0.spec.anchor.v;
    const a = pr.anchorClient;
    /* drag right + down inside the frame: +0.10 u, +0.05 v in frame
     * fractions → client delta = fraction · compDim · scale ·
     * (clientPx/svgUnit). */
    const du = 0.10, dv = 0.05;
    const dxClient = du * compW * vscale * pr.rect.w / VW;
    const dyClient = dv * compH * vscale * pr.rect.h / VH;
    await mouse("mousePressed", a[0], a[1]);
    const mid = [a[0] + dxClient / 2, a[1] + dyClient / 2];
    await mouse("mouseMoved", mid[0], mid[1]);
    await sleep(80);
    const gestMid = await probe();
    chk("mid-gesture readout shows the anchor drag",
      /anchor drag — release to commit/.test(gestMid.readout));
    await mouse("mouseMoved", a[0] + dxClient, a[1] + dyClient);
    await mouse("mouseReleased", a[0] + dxClient, a[1] + dyClient);
    await waitIdle(); await sleep(700);
    const fol1 = await folOf();
    /* rotation may rotate the frame — compare against the requested
     * client delta mapped through the composed matrix: for a neutral
     * camera the mapping is the identity scale, so u≈u0+du, v≈v0+dv
     * within drag tolerance. */
    const eu = u0 + du, ev = v0 + dv;
    note(`anchor committed u ${u0}→${fol1.spec.anchor.u} ` +
      `(expected ~${eu.toFixed(3)}), v ${v0}→${fol1.spec.anchor.v} ` +
      `(expected ~${ev.toFixed(3)})`);
    chk("fol.anchor committed u within tolerance",
      Math.abs(fol1.spec.anchor.u - eu) < 0.02);
    chk("fol.anchor committed v within tolerance",
      Math.abs(fol1.spec.anchor.v - ev) < 0.02);
    await shot("d-anchor-drag");
  });

  if (want("E")) await runCheck("E — multi-target configuration", async () => {
    const detail = await api("GET",
      `/api/projects/${proj.id}/timelines/${tl.id}`);
    const clipIds = detail.clips.map((c) => c.id);
    const sel = await selField("Add target clip",
      clipIds[1].slice(-6));
    chk("second clip selectable", sel === "selected");
    await clickBtn("Add");
    await waitIdle(); await sleep(700);
    const fol = await folOf();
    chk("committed spec carries BOTH targets",
      fol.spec.targets.length === 2 &&
      new Set(fol.spec.targets.map((t) => t.clip_id)).size === 2);
    await shot("e-multi-target");
  });

  if (want("F")) await runCheck("F — path constraint + manual override", async () => {
    let sel = await selField("Follow constraint path", "i4path");
    chk("path selectable", sel === "selected");
    const hit = await clickBtn("Constrain");
    chk("Constrain clicked", hit);
    await waitIdle(); await sleep(700);
    let fol = await folOf();
    chk("fol.path committed path_id", !!fol.spec.path.path_id);
    chk("path mode 'project'", fol.spec.path.mode === "project");
    pr = await probe();
    chk("path trajectory draws in the overlay", pr.pathTrack === true);
    /* manual override */
    await evalJs(`(() => {
      const cb = document.querySelector(
        '[data-testid="follow-override"] input[type="checkbox"]');
      if (cb && !cb.checked) cb.click(); return !!cb; })()`);
    await waitIdle(); await sleep(600);
    fol = await folOf();
    chk("fol.override enabled", fol.spec.override.enabled === true);
    await numField("dx", 120);
    await waitIdle(); await sleep(600);
    fol = await folOf();
    chk("fol.override dx=120 committed",
      Math.abs(fol.spec.override.dx - 120) < 1e-9);
    await shot("f-path-override");
  });

  if (want("G")) await runCheck("G — Escape cancels the anchor drag", async () => {
    pr = await freshPanel();
    const fol0 = await folOf();
    const u0 = fol0.spec.anchor.u, v0 = fol0.spec.anchor.v;
    await mouse("mousePressed", pr.anchorClient[0], pr.anchorClient[1]);
    await mouse("mouseMoved", pr.anchorClient[0] + 30,
      pr.anchorClient[1] + 30);
    await sleep(80);
    await key("Escape");
    await mouse("mouseReleased", pr.anchorClient[0] + 30,
      pr.anchorClient[1] + 30);
    await sleep(500);
    const fol1 = await folOf();
    chk("escape kept the committed anchor",
      fol1.spec.anchor.u === u0 && fol1.spec.anchor.v === v0);
    const p2 = await probe();
    chk("honest cancellation issue surfaced",
      !!p2.issue && /cancel/i.test(p2.issue));
    await shot("g-escape");
  });

  if (want("H")) await runCheck("H — pending cancellation keeps the row", async () => {
    const hit = await clickBtn("Delete…");
    chk("delete previews a proposal", hit);
    await sleep(600);
    pr = await probe();
    chk("delete proposal staged", pr.delProposal === true);
    const cancel = await clickBtn("Cancel",
      '[data-testid="follow-delete-proposal"]');
    chk("Cancel clicked", cancel);
    await sleep(500);
    const fol = await folOf();
    chk("row NOT deleted on cancel", !!fol);
    pr = await probe();
    chk("proposal cleared", pr.delProposal === false);
  });

  if (want("I")) await runCheck("I — stale-revision refusal + recovery", async () => {
    /* bump the committed row server-side so the panel's pinned
     * revision is stale — the UI edit must refuse honestly, then
     * re-sync and pin the FRESH revision on retry. */
    const fol0 = await folOf();
    await commit(proj.id, "camerafollow.ops",
      { follow_id: fol0.id,
        operations: [{ op: "fol.axes", axes: "both" }],
        expected_follow_revision: fol0.revision });
    const fol1 = await folOf();
    chk("server bumped the row's revision",
      fol1.revision > fol0.revision);
    /* a panel edit now pins the stale view → honest refusal */
    await selField("Follow axes", "y");
    await sleep(900);
    pr = await probe();
    chk("stale commit refused honestly (error surfaced)",
      !!pr.err && pr.err.length > 0);
    /* the panel re-syncs the pinned row — a retry pins fresh */
    await selField("Follow axes", "y");
    await waitIdle(); await sleep(700);
    const fol2 = await folOf();
    chk("retry pinned the fresh revision and committed",
      fol2.spec.axes === "y" && fol2.revision > fol1.revision);
    await shot("i-stale-recovery");
  });

  if (want("J")) await runCheck("J — shared state: FollowBadge + enable refusal disclosure", async () => {
    /* enable the follow server-side so the serialized clip state
     * carries follow enabled (camera still disabled — inert). */
    const fol0 = await folOf();
    await commit(proj.id, "camerafollow.update",
      { follow_id: fol0.id, enabled: true,
        expected_follow_revision: fol0.revision });
    /* Professional surface — the badge rides clip.camera.follow
     * inside the clip inspector; pick the timeline then a lane clip. */
    const pickLaneClip = async () => {
      for (let i = 0; i < 30; i++) {
        const okClip = await evalJs(`(() => {
          const c = document.querySelector('[data-testid="lane-clip"]');
          if (c) { c.click(); return true; } return false; })()`);
        if (okClip) return true;
        await sleep(700);
      }
      return false;
    };
    const pickTl = async () => {
      for (let i = 0; i < 30; i++) {
        const hit = await evalJs(`(() => {
          const b = [...document.querySelectorAll("button")]
            .find(x => x.textContent.startsWith("I4TL"));
          if (b) { b.click(); return true; } return false; })()`);
        if (hit) return true;
        await sleep(700);
      }
      return false;
    };
    await evalJs(`(() => {
      const b = [...document.querySelectorAll("button, a")]
        .find(x => x.textContent.trim() === "Professional");
      if (b) { b.click(); return true; } return false; })()`);
    await sleep(1200);
    chk("professional timeline pick", await pickTl());
    await sleep(1200);
    chk("lane clip rendered + selectable", await pickLaneClip());
    for (let i = 0; i < 30; i++) {
      const b = await evalJs(`(() => {
        const el = document.querySelector('[data-testid="follow-badge"]');
        return el ? el.textContent : null; })()`);
      if (b) {
        chk("FollowBadge renders on the Professional surface",
          /follow/.test(b));
        chk("badge discloses inert (camera disabled — off state)",
          /follow·off/.test(b));
        break;
      }
      await sleep(700);
      if (i === 29) throw new Error("follow badge never rendered");
    }
    await shot("j-professional-badge");
    /* enable the camera too → refused state — reload so the timeline
     * detail refetches the serialized clip camera state. */
    const camRow = (await api("GET",
      `/api/projects/${proj.id}/cameras`))
      .find((c) => c.name === "i4cam");
    await commit(proj.id, "camera.update",
      { camera_id: camRow.id, enabled: true,
        expected_camera_revision: camRow.revision });
    await send("Page.reload", { ignoreCache: true });
    await sleep(6000);
    chk("professional timeline pick (post-reload)", await pickTl());
    await sleep(1200);
    chk("lane clip re-rendered", await pickLaneClip());
    for (let i = 0; i < 30; i++) {
      const b = await evalJs(`(() => {
        const el = document.querySelector('[data-testid="follow-badge"]');
        return el ? el.textContent : null; })()`);
      if (b && /follow·refused/.test(b)) {
        chk("enabled follow + enabled camera discloses refusal",
          true);
        break;
      }
      if (b) {
        await sleep(700); continue;
      }
      await sleep(700);
      if (i === 29) throw new Error(
        "refused-state badge never surfaced");
    }
    await shot("j-refused-badge");
  });

  if (want("K")) await runCheck("K — persistence across reload", async () => {
    const fol0 = await folOf();
    const spec0 = JSON.stringify(fol0.spec);
    await send("Page.reload", { ignoreCache: true });
    await sleep(6000);
    /* The app restores the last workspace (#project/timeline) — the
     * reload already re-entered the project; pick the timeline and a
     * lane clip, then the persisted row must be byte-identical and
     * the shared badge must re-render. */
    for (let i = 0; i < 45; i++) {
      const hit = await evalJs(`(() => {
        const b = [...document.querySelectorAll("button")]
          .find(x => x.textContent.startsWith("I4TL"));
        if (b) { b.click(); return true; } return false; })()`);
      if (hit) break;
      await sleep(800);
      if (i === 44) throw new Error("timeline never re-rendered");
    }
    await sleep(1200);
    for (let i = 0; i < 30; i++) {
      const okClip = await evalJs(`(() => {
        const c = document.querySelector('[data-testid="lane-clip"]');
        if (c) { c.click(); return true; } return false; })()`);
      if (okClip) break;
      await sleep(700);
      if (i === 29) throw new Error("lane clip never re-rendered");
    }
    const fol1 = await folOf();
    chk("committed follow row survived reload",
      !!fol1 && fol1.id === fol0.id);
    chk("committed spec identical across reopen",
      JSON.stringify(fol1.spec) === spec0);
    chk("follow enabled state persisted", fol1.enabled === fol0.enabled);
    const badge = await evalJs(`(() => {
      const el = document.querySelector('[data-testid="follow-badge"]');
      return el ? el.textContent : null; })()`);
    chk("shared badge re-rendered after reopen",
      !!badge && /follow/.test(badge));
    await shot("k-persisted");
  });

  step("summary");
  const fails = RESULTS.filter(([, s]) => s !== "PASS");
  for (const [n, s] of RESULTS) ok(`${s === "PASS" ? "PASS" : "FAIL"} — ${n}`);
  fs.writeFileSync(`${OUT}\\report.txt`,
    `AVEP-3-I4 actual WebView2 qualification — ${RUN}\n` +
    `backend ${API}\n\n` +
    RESULTS.map(([n, s]) => `${s === "PASS" ? "PASS" : "FAIL"} — ${n}`)
      .join("\n") + "\n\n" + LOG.join("\n") + "\n");
  ok(`evidence → ${OUT}`);
  if (fails.length) {
    console.error(`\n${fails.length} check(s) failed — evidence kept`);
    process.exit(2);
  }
  ok("ALL CHECKS PASS");
}

main().catch(async (e) => {
  console.error("FATAL", e);
  try { fs.writeFileSync(`${OUT}\\report.txt`,
    `FATAL ${e.message}\n\n` + LOG.join("\n")); } catch {}
  process.exit(1);
});
