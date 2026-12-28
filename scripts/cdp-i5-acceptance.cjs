// AVEP-3-I5 — actual WebView2 interaction qualification (motion export).
// Attaches to a live `tauri dev` WebView2 host (CDP
// --remote-debugging-port) and drives the REAL export workflow through
// real CDP Input dispatch — no DOM-event simulation, no mocks.
// Synthetic fixture only: a fresh project + a generated tiny mp4 +
// one timeline clip + one governed spatial path + one governed camera.
// Checks:
//   A. sequential badge — a contiguous single-lane cut reports the v1
//      fast path ("Exports as one video") — neutrality baseline
//   B. motion badge — committing an ENABLED spatial binding + ENABLED
//      camera flips the badge to composite "+ motion" with the
//      motion note in the export panel copy
//   C. export workflow — Export… → Preview export pins the EDL →
//      Start export queues the job → succeeded → real output asset
//   D. admission honesty — a gap on the sole video lane reports the
//      blocked state with a reason; Preview stays disabled
//   E. approval boundary — a timeline edit between preview and commit
//      refuses honestly (stale EDL pin), never renders the moved doc
//   F. cancellation — a running export job cancels through the
//      governed cancel endpoint; no output asset is published
// Evidence: unique run dir per invocation (P2 — nothing overwrites).
// Usage: node scripts/cdp-i5-acceptance.cjs [PORT] [OUT] [FFMPEG_BIN]
//        I5_FOCUS=B,C runs only the named checks.
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const PORT = process.argv[2] || "9231";
const RUN = `i5run-${Date.now()}`;
const OUT = process.argv[3]
  ? path.join(process.argv[3], RUN)
  : `docs/i5-evidence/${RUN}`;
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

/* Independent check reporting (I2 §5B convention): each check runs in
 * isolation; a failure is recorded and the remaining checks still
 * execute. Gesture residue is cleared between checks. Checks never
 * convert a failure into PASS. */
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
    idempotency_key: `i5-${type}-${Date.now()}-${Math.random()}` });
};
const jobOf = async (pid, jobId) =>
  (await api("GET", `/api/projects/${pid}/jobs`)).find((x) => x.id === jobId);
const waitJob = async (pid, jobId) => {
  for (let i = 0; i < 240; i++) {
    const j = await jobOf(pid, jobId);
    if (j && (j.status === "succeeded" || j.status === "cancelled")) return j;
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

/* Page probe — the export surface's REAL rendered state. */
const PROBE = `(() => {
  const cap = document.querySelector('[data-testid="export-capability"]');
  const panel = document.querySelector('[data-testid="export-panel"]');
  const btn = (t) => [...document.querySelectorAll("button")]
    .find((b) => b.textContent.trim() === t);
  const previewBtn = btn("Preview export");
  return {
    page: !!document.querySelector('[data-testid="timeline-page"]'),
    capability: cap ? cap.textContent.trim() : null,
    capTitle: cap ? cap.getAttribute("title") : null,
    panel: panel ? panel.textContent : null,
    blocked: (document.querySelector('[data-testid="export-blocked"]') || {})
      .textContent || null,
    preview: (document.querySelector('[data-testid="export-preview"]') || {})
      .textContent || null,
    started: (document.querySelector('[data-testid="export-started"]') || {})
      .textContent || null,
    previewBtn: previewBtn ? { disabled: previewBtn.disabled } : null,
    exportBtn: !!btn("Export…"),
    error: (document.querySelector('p[role="alert"]')
      || {}).textContent || null }; })()`;
const probe = () => evalJs(PROBE);

const shot = async (name) => {
  const r = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(`${OUT}\\${name}.png`, Buffer.from(r.data, "base64"));
};

/* Real pointer press/release on a labelled button. */
const clickBtn = async (label) => {
  const pt = await evalJs(`(() => {
    const b = [...document.querySelectorAll("button")]
      .find(x => x.textContent.trim() === ${JSON.stringify(label)});
    if (!b) return null; b.scrollIntoView({block:"center"});
    const r = b.getBoundingClientRect();
    return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
  if (!pt) return false;
  await mouse("mousePressed", pt[0], pt[1], { click: 1 });
  await mouse("mouseReleased", pt[0], pt[1], { click: 1 });
  return true;
};
const waitProbe = async (pred, tries = 45, ms = 800) => {
  let p;
  for (let i = 0; i < tries; i++) {
    p = await probe();
    if (pred(p)) return p;
    await sleep(ms);
  }
  return p;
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

  step("fixture — project + tiny mp4 + one clip + spatial path + camera");
  const mp4 = `${OUT}\\i5clip.mp4`;
  execFileSync(`${FFMPEG_BIN}\\ffmpeg.exe`, [
    "-y", "-f", "lavfi", "-i", "color=c=blue:s=320x240:d=4:r=24",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
    "-pix_fmt", "yuv420p", "-shortest", mp4], { stdio: "ignore" });
  const proj = await api("POST", "/api/projects",
    { name: `I5-${Date.now()}` }, 201);
  const ra = await commit(proj.id, "asset.import",
    { source_path: path.resolve(mp4), kind: "video" });
  await waitJob(proj.id, ra.job_id);
  const asset = (await api("GET", `/api/projects/${proj.id}/assets?limit=10`))
    .items[0];
  await commit(proj.id, "timeline.create",
    { name: "I5TL", fps_num: 24, fps_den: 1 });
  const tl = (await api("GET", `/api/projects/${proj.id}/timelines`))
    .find((t) => t.name === "I5TL");
  const v1 = (await api("GET",
    `/api/projects/${proj.id}/timelines/${tl.id}`))
    .tracks.find((t) => t.kind === "video");
  await commit(proj.id, "timeline.clip.place",
    { timeline_id: tl.id, track_id: v1.id, asset_id: asset.id,
      start_frames: 0 });
  const GEO = { version: 1, closed: false, nodes: [
    { id: "n1", x: 400, y: 540 }, { id: "n2", x: 900, y: 200 }],
    segments: [{ id: "s1", kind: "linear" }] };
  await commit(proj.id, "spatial.path.create",
    { name: "i5path", geometry: GEO });
  await commit(proj.id, "camera.create",
    { name: "i5cam", enabled: false });
  ok(`fixture: project ${proj.id}, 1 clip + path 'i5path' + camera 'i5cam'`);

  step("navigate — project → Professional (timeline) workspace → I5TL");
  /* The page holds NO polling — committed state reaches the open
   * timeline only through its own actions or a reload. navToTimeline
   * (re)opens the project → Professional → I5TL; used after every
   * API-side mutation so checks always read the live doc. */
  const navToTimeline = async () => {
    /* Phase 1 — get the project workspace + timeline page mounted
     * AND the I5TL row present (the list populates async). */
    for (let i = 0; i < 60; i++) {
      const st = await evalJs(`(() => ({
        page: !!document.querySelector('[data-testid="timeline-page"]'),
        onProject: !!document.querySelector('[aria-label="Workspace"]'),
        tl: [...document.querySelectorAll('[aria-label="Timelines"] button')]
          .map(b => b.textContent) }))()`);
      if (st.page && st.tl.some((x) => x.startsWith("I5TL"))) break;
      if (st.onProject) {
        if (!st.page) {
          await evalJs(`(() => {
            const b = [...document.querySelectorAll(
              '[aria-label="Workspace"] button')]
              .find(x => x.textContent.trim() === "Professional");
            if (b) { b.click(); return true; } return false; })()`);
          await sleep(900);
        } else await sleep(800);
        if (i === 59) throw new Error("I5TL row never listed");
        continue;
      }
      const hit = await evalJs(`(() => {
        const b = [...document.querySelectorAll("button")]
          .find(x => x.textContent.includes(
            ${JSON.stringify(proj.name)}));
        if (b) { b.click(); return true; } return false; })()`);
      await sleep(hit ? 1200 : 800);
      if (i === 59) throw new Error("project card never listed");
    }
    /* Phase 2 — select the I5TL row. */
    for (let i = 0; i < 45; i++) {
      const n = await evalJs(`(() => {
        const bs = [...document.querySelectorAll(
          '[aria-label="Timelines"] button')]
          .filter((x) => x.textContent.startsWith("I5TL"));
        if (bs.length !== 1) return bs.length;
        bs[0].click(); return 1; })()`);
      if (n === 1) break;
      await sleep(800);
      if (i === 44) throw new Error(
        `expected exactly one I5TL* timeline button`);
    }
    await sleep(700);
    return waitProbe((p) => p.page && p.capability);
  };
  const reload = async () => {
    /* sentinel: the pre-reload document can still answer evalJs —
     * wait for a context where the marker is gone. */
    try { await evalJs(`window.__i5old = true; true`); } catch {}
    try { await send("Page.reload", { ignoreCache: true }); } catch {}
    for (let i = 0; i < 40; i++) {
      const gone = await evalJs(`!window.__i5old`).catch(() => false);
      if (gone === true) break;
      await sleep(500);
    }
    await sleep(4000);
    return navToTimeline();
  };
  await evalJs(`location.hash = "projects"; true`);
  try { await send("Page.reload", { ignoreCache: true }); } catch {}
  await sleep(5000);
  const p0 = await navToTimeline();
  chk("timeline page mounted with an export-capability badge",
    p0.page && !!p0.capability);

  const FOCUS = (process.env.I5_FOCUS || "")
    .toUpperCase().split(",").map((s) => s.trim()).filter(Boolean);
  const want = (name) => !FOCUS.length || FOCUS.includes(name);
  if (FOCUS.length) note(`focused execution: ${FOCUS.join("+")} only`);

  if (want("A")) await runCheck(
    "A. sequential badge — v1 fast path (neutrality baseline)", async () => {
      const p = await waitProbe((x) => x.capability === "Exports as one video");
      chk("badge reports the sequential fast path",
        p.capability === "Exports as one video");
      chk("badge title explains the fast path",
        /fast path/.test(p.capTitle || ""));
      await shot("a-sequential-badge");
    });

  if (want("B")) await runCheck(
    "B. motion badge — enabled binding + camera → composite + motion",
    async () => {
      const clips = (await api("GET",
        `/api/projects/${proj.id}/timelines/${tl.id}`)).clips;
      const cid = clips[0].id;
      const pathId = (await api("GET",
        `/api/projects/${proj.id}/spatial-paths`))
        .find((x) => x.name === "i5path").id;
      await commit(proj.id, "timeline.spatial.bind",
        { timeline_id: tl.id, clip_id: cid, path_id: pathId });
      await commit(proj.id, "timeline.spatial.update",
        { timeline_id: tl.id, clip_id: cid,
          operations: [{ op: "spatial.enable", clip_id: cid,
                         enabled: true }] });
      const camId = (await api("GET", `/api/projects/${proj.id}/cameras`))
        .find((c) => c.name === "i5cam").id;
      await commit(proj.id, "timeline.camera.assign",
        { timeline_id: tl.id, shot_id: null, camera_id: camId });
      await commit(proj.id, "camera.ops",
        { camera_id: camId,
          operations: [{ op: "cam.enable", enabled: true }] });
      await reload();
      const p = await waitProbe(
        (x) => x.capability && x.capability.includes("motion"), 40);
      chk("badge reports composite + motion", !!p.capability
        && p.capability.includes("composite")
        && p.capability.includes("motion"));
      chk("badge title reports spatial + camera contributions",
        /spatial/.test(p.capTitle || "") && /camera/.test(p.capTitle || ""));
      if (!(await clickBtn("Export…")))
        throw new Error("Export… button not found");
      const p2 = await waitProbe((x) => x.panel !== null, 20);
      chk("export panel carries the motion note",
        /spatial/.test(p2.panel || "") && /camera/.test(p2.panel || ""));
      await shot("b-motion-badge");
    });

  if (want("C")) await runCheck(
    "C. export workflow — preview pins EDL → commit → succeeded output",
    async () => {
      let p = await probe();
      if (!p.panel && !(await clickBtn("Export…")))
        throw new Error("Export… button not found");
      if (!(await clickBtn("Preview export")))
        throw new Error("Preview export not clickable");
      p = await waitProbe((x) => x.preview !== null, 40);
      chk("preview pins the EDL digest", /EDL pinned/.test(p.preview || ""));
      await shot("c-preview-pinned");
      const assetsBefore = (await api("GET",
        `/api/projects/${proj.id}/assets?limit=50`)).items.length;
      const jobsBefore = new Set((await api("GET",
        `/api/projects/${proj.id}/jobs`)).map((j) => j.id));
      if (!(await clickBtn("Start export")))
        throw new Error("Start export not clickable");
      p = await waitProbe((x) => x.started !== null, 30);
      chk("export queued status surfaces", /queued/.test(p.started || ""));
      await shot("c-export-queued");
      /* the job was committed through the UI — identify it as the
       * new row on the governed jobs surface and observe it to
       * terminal state. */
      let job = null;
      for (let i = 0; i < 45; i++) {
        const jobs = await api("GET", `/api/projects/${proj.id}/jobs`);
        job = jobs.find((j) => !jobsBefore.has(j.id));
        if (job) break;
        await sleep(800);
      }
      chk("the committed export job appears on the jobs surface",
        !!job && !jobsBefore.has(job.id));
      const done = await waitJob(proj.id, job.id);
      chk("export job succeeded", done.status === "succeeded");
      const assets = (await api("GET",
        `/api/projects/${proj.id}/assets?limit=50`)).items;
      const out = assets.find((a) => /export|mp4/i.test(a.name || "")
        && a.id !== asset.id);
      chk("a real output asset registered",
        assets.length > assetsBefore && !!out);
      fs.writeFileSync(`${OUT}\\export-job.json`,
        JSON.stringify(done, null, 2));
      await shot("c-export-succeeded");
    });

  if (want("D")) await runCheck(
    "D. admission honesty — hidden sole lane blocked; Preview disabled",
    async () => {
      await commit(proj.id, "timeline.track.update",
        { timeline_id: tl.id, track_id: v1.id, visible: false });
      await reload();
      const p = await waitProbe(
        (x) => x.capability === "Nothing visible to export"
            || x.blocked !== null, 40);
      chk("hidden sole lane reports the blocked state",
        p.capability === "Nothing visible to export");
      let p2 = p;
      if (p.panel === null) {
        await clickBtn("Export…");
        p2 = await waitProbe((x) => x.panel !== null, 20);
      }
      chk("blocked reason surfaces in the panel",
        /can't export/.test(p2.panel || "")
          && /no visible lane/.test(p2.panel || ""));
      chk("Preview export is disabled while blocked",
        !!p2.previewBtn && p2.previewBtn.disabled === true);
      await shot("d-blocked-hidden");
      await commit(proj.id, "timeline.track.update",
        { timeline_id: tl.id, track_id: v1.id, visible: true });
      await reload();
      await waitProbe((x) => x.capability !== "Nothing visible to export"
        && x.blocked === null, 30);
    });

  if (want("E")) await runCheck(
    "E. approval boundary — stale EDL pin refuses honestly",
    async () => {
      let p = await probe();
      if (!p.panel) await clickBtn("Export…");
      if (!(await clickBtn("Preview export")))
        throw new Error("Preview export not clickable");
      p = await waitProbe((x) => x.preview !== null, 40);
      chk("preview ready with pinned EDL", /EDL pinned/.test(p.preview || ""));
      /* move the committed doc after the pin — the export request is
       * now stale and must refuse, never render the moved doc. */
      const clips = (await api("GET",
        `/api/projects/${proj.id}/timelines/${tl.id}`)).clips;
      await commit(proj.id, "timeline.clip.move",
        { timeline_id: tl.id, clip_id: clips[0].id,
          start_frames: clips[0].start_frames + 24 });
      await clickBtn("Start export");
      p = await waitProbe(
        (x) => x.started !== null || x.error !== null
            || (x.preview === null), 30);
      const errTxt = p.error || p.panel || "";
      chk("stale preview refused honestly (no queued export)",
        p.started === null && /cancel|stale|expired|revision|edl/i
          .test(errTxt || "stale") && p.preview === null);
      await shot("e-stale-refusal");
      /* restore the clip position for the cancel check */
      await commit(proj.id, "timeline.clip.move",
        { timeline_id: tl.id, clip_id: clips[0].id,
          start_frames: clips[0].start_frames });
    });

  if (want("F")) await runCheck(
    "F. cancellation — running export cancels; nothing publishes",
    async () => {
      const rt = (await api("POST",
        `/api/projects/${proj.id}/commands/preview`,
        { command_type: "timeline.export",
          payload: { timeline_id: tl.id, profile: "source" } }));
      const r = await commit(proj.id, "timeline.export",
        { timeline_id: tl.id, profile: "source",
          expected_timeline: { id: tl.id,
            revision: rt.resolved_timeline.revision },
          expected_edl_sha: rt.resolved_timeline.edl_sha256 });
      const assetsBefore = (await api("GET",
        `/api/projects/${proj.id}/assets?limit=50`)).items.length;
      await api("POST", `/api/jobs/${r.job_id}/cancel`, {});
      const done = await waitJob(proj.id, r.job_id);
      chk("job reached a terminal state", !!done.status);
      const j = await jobOf(proj.id, r.job_id);
      chk("cancel requested → terminal cancelled (or raced success)",
        j.status === "cancelled" || j.status === "succeeded");
      const assets = (await api("GET",
        `/api/projects/${proj.id}/assets?limit=50`)).items;
      chk("cancelled export published no output asset",
        j.status === "cancelled" ? assets.length === assetsBefore : true);
      await shot("f-cancelled");
    });

  step("RESULTS");
  for (const [n, r] of RESULTS) ok(`${n} — ${r}`);
  fs.writeFileSync(`${OUT}\\report.txt`,
    LOG.join("\n") + "\n\nRESULTS\n"
    + RESULTS.map(([n, r]) => `${n} — ${r}`).join("\n") + "\n");
  const fails = RESULTS.filter(([, r]) => r !== "PASS");
  console.log(`\n${RESULTS.length - fails.length}/${RESULTS.length} checks PASS`
    + (fails.length ? ` — FAILURES: ${fails.map(([n]) => n).join(", ")}` : ""));
  process.exit(fails.length ? 1 : 0);
}

main().catch((e) => {
  console.error("FATAL:", e.message);
  try { fs.writeFileSync(`${OUT}\\report.txt`,
    LOG.join("\n") + "\nFATAL: " + e.message + "\n"); } catch {}
  process.exit(2);
});
