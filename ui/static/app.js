/* Voice Agent Studio: talk to the agent (animated face) and browse latency metrics. */
(() => {
  "use strict";

  const LK = window.LivekitClient;
  const $ = (sel) => document.querySelector(sel);
  const svgNS = "http://www.w3.org/2000/svg";
  const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // Pipeline stages shown everywhere (colors are validated categorical slots 1–3).
  const STAGES = [
    { key: "end_of_turn_delay", label: "Turn detection", color: "--series-1", help: "You stop talking → agent decides you're done" },
    { key: "llm_ttft", label: "LLM first token", color: "--series-2", help: "LLM request → first token" },
    { key: "tts_ttfb", label: "TTS first audio", color: "--series-3", help: "First text sent to TTS → first audio back" },
  ];
  const E2E = { key: "e2e_latency", label: "Heard delay (e2e)", color: "--series-e2e", help: "You stop talking → agent audio starts" };

  function fmtMs(v) {
    if (v == null || Number.isNaN(v)) return "–";
    return v < 1000 ? `${Math.round(v)} ms` : `${(v / 1000).toFixed(v < 10000 ? 2 : 1)} s`;
  }
  function fmtMsParts(v) {
    if (v == null) return ["–", ""];
    return v < 1000 ? [String(Math.round(v)), "ms"] : [(v / 1000).toFixed(2), "s"];
  }
  function quantile(vals, q) {
    if (!vals.length) return null;
    const s = [...vals].sort((a, b) => a - b);
    const pos = (s.length - 1) * q;
    const lo = Math.floor(pos), hi = Math.ceil(pos);
    return s[lo] + (s[hi] - s[lo]) * (pos - lo);
  }
  const values = (rows, key) => rows.map((r) => r[key]).filter((v) => v != null);
  const fmtTime = (ts) => new Date(ts * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });

  function legendHTML() {
    return STAGES.map((s) => `<span><i class="swatch" style="background:var(${s.color})"></i>${s.label}</span>`).join("")
      + `<span><i class="swatch line" style="background:var(${E2E.color})"></i>${E2E.label}</span>`;
  }
  $("#live-legend").innerHTML = legendHTML();
  $("#chart-legend").innerHTML = legendHTML();

  // ------------------------------------------------------------------ mode (cloud / local)
  let agentCommand = "python run_agent.py dev";
  let agentNoiseFilter = "off";
  fetch("/api/config").then((r) => r.json()).then((cfg) => {
    agentCommand = cfg.agent_command;
    agentNoiseFilter = cfg.noise_filter || "off";
    updateMicNote();
    document.querySelectorAll(".agent-cmd").forEach((el) => (el.textContent = agentCommand));
    const badge = $("#mode-badge");
    badge.textContent = cfg.mode === "local" ? "Local" : "Cloud";
    badge.dataset.mode = cfg.mode;
    badge.title = `LiveKit server: ${cfg.livekit_url}`;
    badge.hidden = false;
  }).catch(() => {});

  // ------------------------------------------------------------------ tabs
  document.querySelectorAll(".tab").forEach((tab) =>
    tab.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((t) => t.setAttribute("aria-selected", String(t === tab)));
      document.querySelectorAll(".view").forEach((v) => (v.hidden = v.id !== `view-${tab.dataset.view}`));
      if (tab.dataset.view === "metrics") loadMetrics();
    })
  );

  // ================================================================== FACE
  const face = $("#face");
  const head = $("#head");
  const halo = $("#halo");
  const pupils = [...face.querySelectorAll(".pupil")];
  const mouth = $("#mouth");

  const N_BARS = 11, BAR_W = 8, GAP = 5;
  const HALF = (N_BARS * BAR_W + (N_BARS - 1) * GAP) / 2;
  const MIN_H = 6, MAX_H = 50;
  const bars = [];
  for (let i = 0; i < N_BARS; i++) {
    const r = document.createElementNS(svgNS, "rect");
    r.setAttribute("width", BAR_W);
    r.setAttribute("rx", BAR_W / 2);
    r.setAttribute("fill", "var(--mouth)");
    mouth.appendChild(r);
    bars.push(r);
  }
  const barX = (i) => -HALF + i * (BAR_W + GAP);
  // smile: bar centres sit on a gentle curve, edges higher than the middle
  const smileY = (x) => -10 * ((x / HALF) ** 2);

  let faceState = "disconnected";
  const levels = new Float32Array(N_BARS).fill(MIN_H);
  const pupilPos = { x: 0, y: 0 };
  const pointer = { x: null, y: null };
  let haloLevel = 0, bob = 0;

  let agentAnalyser = null, agentBins = null;
  let micAnalyser = null, micBuf = null;

  window.addEventListener("pointermove", (e) => { pointer.x = e.clientX; pointer.y = e.clientY; });

  function setFaceState(s) {
    faceState = s;
    face.dataset.state = s;
    const pill = $("#status");
    pill.dataset.state = s;
    $("#status-text").textContent = {
      disconnected: "Offline", connecting: "Connecting…", initializing: "Waking up…",
      idle: "Listening", listening: "Listening", thinking: "Thinking…", speaking: "Speaking",
    }[s] || s;
  }

  function blinkLoop() {
    const awake = !["disconnected", "connecting", "initializing"].includes(faceState);
    if (awake) {
      face.classList.add("blink");
      setTimeout(() => face.classList.remove("blink"), 130);
      if (Math.random() < 0.2) setTimeout(() => { face.classList.add("blink"); setTimeout(() => face.classList.remove("blink"), 120); }, 260);
    }
    setTimeout(blinkLoop, 2400 + Math.random() * 3600);
  }
  blinkLoop();

  function animate(t) {
    // ---- mouth: frequency bands from the agent's voice, mirrored from the centre
    const target = new Float32Array(N_BARS).fill(MIN_H);
    let energy = 0;
    if (agentAnalyser) {
      agentAnalyser.getByteFrequencyData(agentBins);
      const mid = (N_BARS - 1) / 2;
      for (let i = 0; i < N_BARS; i++) {
        const d = Math.abs(i - mid); // 0 at centre
        const start = 2 + Math.round(d * 3);
        let sum = 0;
        for (let b = start; b < start + 3; b++) sum += agentBins[b] || 0;
        let v = sum / 3 / 255;
        v = Math.min(1, Math.pow(v, 1.5) * 1.8) * (1 - d * 0.06);
        target[i] = MIN_H + v * (MAX_H - MIN_H);
        energy += v;
      }
      energy /= N_BARS;
    }
    for (let i = 0; i < N_BARS; i++) {
      const k = target[i] > levels[i] ? 0.55 : 0.2;
      levels[i] += (target[i] - levels[i]) * k;
      const x = barX(i);
      const h = levels[i];
      bars[i].setAttribute("x", x.toFixed(1));
      bars[i].setAttribute("y", (smileY(x + BAR_W / 2) - h / 2).toFixed(1));
      bars[i].setAttribute("height", h.toFixed(1));
    }

    // ---- head bob while speaking
    bob += ((faceState === "speaking" ? energy * 5 : 0) - bob) * 0.25;
    head.setAttribute("transform", `translate(0 ${(-bob).toFixed(2)})`);

    // ---- halo follows your mic level while the agent listens
    let mic = 0;
    if (micAnalyser && (faceState === "listening" || faceState === "idle")) {
      micAnalyser.getFloatTimeDomainData(micBuf);
      let s = 0;
      for (let i = 0; i < micBuf.length; i++) s += micBuf[i] * micBuf[i];
      mic = Math.min(1, Math.sqrt(s / micBuf.length) * 9);
    }
    haloLevel += (mic - haloLevel) * (mic > haloLevel ? 0.5 : 0.1);
    halo.setAttribute("opacity", (haloLevel * 0.85).toFixed(3));
    halo.setAttribute("r", (124 + haloLevel * 10).toFixed(1));

    // ---- pupils
    let tx = 0, ty = 0;
    if (faceState === "thinking") { tx = 6; ty = -8; }
    else if (faceState === "speaking") { tx = Math.sin(t / 900) * 1.5; ty = 1; }
    else if ((faceState === "listening" || faceState === "idle") && pointer.x != null) {
      const r = face.getBoundingClientRect();
      const dx = pointer.x - (r.left + r.width / 2), dy = pointer.y - (r.top + r.height * 0.58);
      const dist = Math.hypot(dx, dy) || 1;
      const m = Math.min(1, dist / 320) * 7;
      tx = (dx / dist) * m; ty = (dy / dist) * m;
    }
    pupilPos.x += (tx - pupilPos.x) * 0.12;
    pupilPos.y += (ty - pupilPos.y) * 0.12;
    pupils.forEach((p) => p.setAttribute("transform", `translate(${pupilPos.x.toFixed(2)} ${pupilPos.y.toFixed(2)})`));

    requestAnimationFrame(animate);
  }
  requestAnimationFrame(animate);

  // ================================================================== CALL
  let room = null, roomName = null, audioCtx = null, livePoll = null, agentWait = null;
  const transcriptEl = $("#transcript");
  const bubbles = new Map();

  function hint(msg, isError = false) {
    const h = $("#hint");
    h.innerHTML = msg;
    h.classList.toggle("error", isError);
  }

  function addBubble(segment, isUser) {
    transcriptEl.querySelector(".empty")?.remove();
    const el = document.createElement("div");
    el.className = `bubble ${isUser ? "user" : "agent"} interim`;
    transcriptEl.appendChild(el);
    bubbles.set(segment, el);
    return el;
  }

  async function onTranscription(reader, participantInfo) {
    const attrs = reader.info.attributes || {};
    const segment = attrs["lk.segment_id"] || reader.info.id;
    const isUser = participantInfo.identity === room?.localParticipant.identity;
    const el = bubbles.get(segment) || addBubble(segment, isUser);
    // user transcripts resend the full text per stream; agent text streams in deltas
    let text = "";
    for await (const chunk of reader) {
      text += chunk;
      el.textContent = text;
      transcriptEl.scrollTop = transcriptEl.scrollHeight;
    }
    if (attrs["lk.transcription_final"] !== "false") el.classList.remove("interim");
  }

  function attachAgentAudio(track) {
    const el = track.attach();
    el.style.display = "none";
    document.body.appendChild(el);
    try {
      const src = audioCtx.createMediaStreamSource(new MediaStream([track.mediaStreamTrack]));
      agentAnalyser = audioCtx.createAnalyser();
      agentAnalyser.fftSize = 512;
      agentAnalyser.smoothingTimeConstant = 0.5;
      agentBins = new Uint8Array(agentAnalyser.frequencyBinCount);
      src.connect(agentAnalyser); // analysis only; playback goes through the <audio> element
    } catch (e) {
      console.warn("visualizer unavailable", e);
    }
  }

  function attachMic() {
    const pub = room.localParticipant.getTrackPublication(LK.Track.Source.Microphone);
    const mst = pub?.track?.mediaStreamTrack;
    if (!mst) return;
    const src = audioCtx.createMediaStreamSource(new MediaStream([mst]));
    micAnalyser = audioCtx.createAnalyser();
    micAnalyser.fftSize = 1024;
    micBuf = new Float32Array(micAnalyser.fftSize);
    src.connect(micAnalyser);
  }

  // ------------------------------------------------------------------ microphone choice
  // NVIDIA Broadcast (Windows) shows up as its own microphone, "Microphone (NVIDIA Broadcast)".
  const micSelect = $("#mic-select");
  const browserNs = $("#browser-ns");
  const prefs = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
  };
  const isBroadcast = (label) => /nvidia broadcast/i.test(label || "");
  const selectedLabel = () => micSelect.selectedOptions[0]?.textContent || "";
  if (prefs.get("browserNs") === "off") browserNs.checked = false;

  async function refreshMics(requestPermission = false) {
    let devices = [];
    try { devices = await LK.Room.getLocalDevices("audioinput", requestPermission); } catch { /* no permission yet */ }
    devices = devices.filter((d) => d.deviceId && d.label);
    const current = micSelect.value || prefs.get("mic") || "";
    micSelect.innerHTML = devices.length
      ? devices.map((d) => `<option value="${esc(d.deviceId)}">${esc(d.label)}</option>`).join("")
      : `<option value="">Default microphone</option>`;
    const options = [...micSelect.options];
    if (options.some((o) => o.value === current)) micSelect.value = current;
    else {
      const nb = options.find((o) => isBroadcast(o.textContent)); // prefer NVIDIA Broadcast if present
      if (nb) { micSelect.value = nb.value; browserNs.checked = false; }
    }
    updateMicNote();
  }

  function updateMicNote() {
    const note = $("#mic-note");
    const parts = [];
    if (isBroadcast(selectedLabel())) {
      parts.push("Using NVIDIA Broadcast: your GPU cleans your voice before the browser gets it.");
      if (browserNs.checked) parts.push("Turn off the browser noise filter so it isn't cleaned twice.");
      if (agentNoiseFilter === "rnnoise") parts.push("RNNoise is also on in the agent; set LOCAL_NOISE_FILTER=off in .env.local to rely on Broadcast alone.");
    }
    note.textContent = parts.join(" ");
    note.hidden = parts.length === 0;
  }

  function captureOptions() {
    const ns = browserNs.checked;
    return {
      deviceId: micSelect.value || undefined,
      noiseSuppression: ns,
      autoGainControl: ns,
      echoCancellation: true, // keeps the agent's own voice from your speakers out of the mic
    };
  }

  async function applyMicSettings() {
    prefs.set("mic", micSelect.value);
    prefs.set("browserNs", browserNs.checked ? "on" : "off");
    updateMicNote();
    const track = room?.localParticipant.getTrackPublication(LK.Track.Source.Microphone)?.track;
    if (!track) return; // applies when the next call starts
    try {
      await track.restartTrack(captureOptions());
      attachMic();
    } catch (e) {
      hint(`Couldn't switch microphone: ${esc(e.message)}`, true);
    }
  }

  micSelect.addEventListener("change", () => {
    if (isBroadcast(selectedLabel())) browserNs.checked = false;
    applyMicSettings();
  });
  browserNs.addEventListener("change", applyMicSettings);
  navigator.mediaDevices?.addEventListener?.("devicechange", () => refreshMics(false));
  refreshMics(false);

  function isAgent(p) {
    return p.isAgent || p.kind === LK.ParticipantKind?.AGENT || "lk.agent.state" in (p.attributes || {});
  }

  async function startCall() {
    $("#btn-start").disabled = true;
    setFaceState("connecting");
    hint("Connecting…");
    try {
      const res = await fetch("/api/token", { method: "POST" });
      const info = await res.json();
      if (!res.ok) throw new Error(info.error || res.statusText);

      audioCtx = new AudioContext();
      await audioCtx.resume();

      room = new LK.Room({ adaptiveStream: true, dynacast: true, audioCaptureDefaults: captureOptions() });
      room
        .on(LK.RoomEvent.TrackSubscribed, (track, _pub, participant) => {
          if (track.kind === LK.Track.Kind.Audio && isAgent(participant)) attachAgentAudio(track);
          else if (track.kind === LK.Track.Kind.Audio) track.attach();
        })
        .on(LK.RoomEvent.TrackUnsubscribed, (track) => track.detach().forEach((el) => el.remove()))
        .on(LK.RoomEvent.ParticipantAttributesChanged, (changed, p) => {
          if ("lk.agent.state" in changed) onAgentState(changed["lk.agent.state"]);
        })
        .on(LK.RoomEvent.ParticipantConnected, (p) => {
          if (p.attributes?.["lk.agent.state"]) onAgentState(p.attributes["lk.agent.state"]);
        })
        .on(LK.RoomEvent.ParticipantDisconnected, (p) => {
          if (isAgent(p)) { setFaceState("connecting"); hint("The agent left the call."); }
        })
        .on(LK.RoomEvent.Disconnected, () => cleanup());
      room.registerTextStreamHandler("lk.transcription", (reader, who) => onTranscription(reader, who).catch(console.error));

      await room.connect(info.url, info.token);
      roomName = info.room;
      await room.startAudio();
      await room.localParticipant.setMicrophoneEnabled(true);
      attachMic();
      refreshMics(false); // device names become visible once mic permission is granted

      // agent may already be in the room
      for (const p of room.remoteParticipants.values()) {
        if (p.attributes?.["lk.agent.state"]) onAgentState(p.attributes["lk.agent.state"]);
      }
      if (faceState === "connecting") setFaceState("initializing");
      hint(`Connected to room <code>${esc(roomName)}</code>. Waiting for the agent…`);
      agentWait = setTimeout(() => {
        if (faceState === "initializing")
          hint(`The agent hasn't joined yet. Is <code>${esc(agentCommand)}</code> running?`, true);
      }, 15000);

      $("#btn-start").hidden = true;
      $("#btn-end").hidden = false;
      $("#btn-mute").hidden = false;
      $("#live-turns").innerHTML = `<p class="empty">Replies will appear here as you talk.</p>`;
      livePoll = setInterval(refreshLive, 3000);
    } catch (e) {
      console.error(e);
      hint(`Couldn't start the call: ${esc(e.message)}`, true);
      await cleanup();
    } finally {
      $("#btn-start").disabled = false;
    }
  }

  function onAgentState(state) {
    clearTimeout(agentWait);
    setFaceState(state);
    if (state === "listening" || state === "idle") hint("Go ahead and talk. The face follows your cursor and the halo shows your mic level.");
  }

  async function cleanup() {
    clearInterval(livePoll);
    clearTimeout(agentWait);
    livePoll = null;
    const r = room;
    room = null;
    if (r) await r.disconnect().catch(() => {});
    agentAnalyser = null; micAnalyser = null;
    if (audioCtx) { audioCtx.close().catch(() => {}); audioCtx = null; }
    setFaceState("disconnected");
    $("#btn-start").hidden = false;
    $("#btn-end").hidden = true;
    $("#btn-mute").hidden = true;
    $("#btn-mute").textContent = "Mute mic";
    if (roomName) setTimeout(refreshLive, 1500); // pick up the last reply's numbers
  }

  $("#btn-start").addEventListener("click", startCall);
  $("#btn-end").addEventListener("click", () => { cleanup(); hint("Call ended. Its numbers are saved on the Metrics tab."); });
  $("#btn-mute").addEventListener("click", async () => {
    if (!room) return;
    const on = room.localParticipant.isMicrophoneEnabled;
    await room.localParticipant.setMicrophoneEnabled(!on);
    $("#btn-mute").textContent = on ? "Unmute mic" : "Mute mic";
  });

  // per-turn segmented bars (used on the Talk tab)
  function turnRowsHTML(rows) {
    const scale = Math.max(1, ...rows.map((r) => Math.max(r.e2e_latency || 0, STAGES.reduce((s, st) => s + (r[st.key] || 0), 0))));
    return rows.map((r) => {
      const segs = STAGES.filter((s) => r[s.key] != null)
        .map((s) => `<span class="seg" style="width:${(r[s.key] / scale) * 100}%;background:var(${s.color})" title="${s.label}: ${fmtMs(r[s.key])}"></span>`).join("");
      const tick = r.e2e_latency != null ? `<span class="e2e-tick" style="left:calc(${(r.e2e_latency / scale) * 100}% - 1px)" title="Heard: ${fmtMs(r.e2e_latency)}"></span>` : "";
      const label = r.user_text ? `“${esc(r.user_text)}”` : `<span class="muted">Greeting</span>`;
      const tip = STAGES.map((s) => `${s.label}: ${fmtMs(r[s.key])}`).join("\n") + `\nHeard: ${fmtMs(r.e2e_latency)}`;
      return `<div class="turn-row" title="${esc(tip)}"><div class="label">${label}</div><div class="total">${fmtMs(r.e2e_latency)}</div><div class="seg-bar">${segs}${tick}</div></div>`;
    }).join("");
  }

  async function refreshLive() {
    if (!roomName) return;
    try {
      const res = await fetch(`/api/turns?room=${encodeURIComponent(roomName)}&limit=50`);
      const { turns } = await res.json();
      if (turns.length) $("#live-turns").innerHTML = turnRowsHTML([...turns].reverse());
    } catch (e) { console.warn(e); }
  }

  // ================================================================== METRICS
  let allTurns = [];
  let chart = null;
  let metricsTimer = null;

  async function loadMetrics() {
    try {
      const res = await fetch("/api/turns?limit=5000");
      allTurns = (await res.json()).turns;
    } catch (e) {
      console.error(e);
      return;
    }
    const sel = $("#f-setup");
    const current = sel.value;
    const setups = [...new Set(allTurns.map((t) => t.setup))];
    sel.innerHTML = `<option value="">All setups</option>` + setups.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join("");
    if (setups.includes(current)) sel.value = current;
    $("#updated").textContent = `Updated ${new Date().toLocaleTimeString()}`;
    renderMetrics();
  }

  function filteredTurns() {
    const setup = $("#f-setup").value;
    const limit = Number($("#f-limit").value);
    let t = setup ? allTurns.filter((r) => r.setup === setup) : allTurns;
    return limit ? t.slice(-limit) : t;
  }

  function renderMetrics() {
    const empty = allTurns.length === 0;
    $("#metrics-empty").hidden = !empty;
    $("#metrics-body").hidden = empty;
    if (empty) return;
    const rows = filteredTurns();
    renderKpis(rows);
    renderChart(rows);
    renderSetups();
    renderRecent(rows);
  }

  function renderKpis(rows) {
    const tiles = [E2E, ...STAGES].map((s) => {
      const v = values(rows, s.key);
      const [num, unit] = fmtMsParts(quantile(v, 0.5));
      const sw = s === E2E ? `<i class="swatch line" style="background:var(${s.color})"></i>` : `<i class="swatch" style="background:var(${s.color})"></i>`;
      return `<div class="card kpi" title="${esc(s.help)}">
        <div class="k-label">${sw}${s.label}</div>
        <div class="k-value">${num}<small>${unit}</small></div>
        <div class="k-foot">median · p90 ${fmtMs(quantile(v, 0.9))} · ${v.length} turns</div>
      </div>`;
    });
    $("#kpis").innerHTML = tiles.join("");
  }

  function renderChart(rows) {
    const surface = cssVar("--surface");
    const text2 = cssVar("--text-2");
    const grid = cssVar("--grid");
    const labels = rows.map((r) => `#${r.id}`);
    const datasets = [
      ...STAGES.map((s) => ({
        type: "bar",
        label: s.label,
        data: rows.map((r) => r[s.key]),
        backgroundColor: cssVar(s.color),
        borderColor: surface,
        borderWidth: { top: 2, bottom: 0, left: 0, right: 0 },
        borderRadius: 4,
        borderSkipped: "bottom",
        stack: "stages",
        maxBarThickness: 26,
        order: 2,
      })),
      {
        type: "line",
        label: E2E.label,
        data: rows.map((r) => r.e2e_latency),
        borderColor: cssVar(E2E.color),
        backgroundColor: cssVar(E2E.color),
        borderWidth: 2,
        pointRadius: 4,
        pointHoverRadius: 6,
        pointBorderColor: surface,
        pointBorderWidth: 2,
        spanGaps: true,
        stack: "e2e",
        order: 1,
      },
    ];

    if (chart) {
      chart.data.labels = labels;
      chart.data.datasets = datasets;
      chart._rows = rows;
      chart.update("none");
      return;
    }
    chart = new Chart($("#chart"), {
      data: { labels, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              title: (items) => {
                const r = chart._rows[items[0].dataIndex];
                return `Turn ${chart.data.labels[items[0].dataIndex] ?? ""} · ${fmtTime(r.created_at)}`;
              },
              label: (item) => ` ${item.dataset.label}: ${fmtMs(item.raw)}`,
              footer: (items) => {
                const r = chart._rows[items[0].dataIndex];
                const said = r.user_text ? `You: “${r.user_text.slice(0, 60)}${r.user_text.length > 60 ? "…" : ""}”` : "Greeting";
                return [said, r.setup];
              },
            },
          },
        },
        scales: {
          x: { stacked: true, grid: { display: false }, ticks: { color: text2, maxRotation: 0, autoSkip: true }, border: { display: false } },
          y: {
            stacked: true,
            beginAtZero: true,
            grid: { color: grid },
            border: { display: false },
            ticks: { color: text2, callback: (v) => fmtMs(v) },
          },
        },
      },
    });
    chart._rows = rows;
  }

  function renderSetups() {
    const groups = new Map();
    for (const r of allTurns) {
      if (!groups.has(r.setup)) groups.set(r.setup, []);
      groups.get(r.setup).push(r);
    }
    const stats = [...groups.entries()].map(([setup, rows]) => {
      const last = rows[rows.length - 1];
      const s = { setup, rows, last, n: rows.length, lastSeen: last.created_at };
      for (const k of [E2E.key, ...STAGES.map((x) => x.key), "transcription_delay"]) s[k] = quantile(values(rows, k), 0.5);
      s.p90 = quantile(values(rows, E2E.key), 0.9);
      return s;
    }).sort((a, b) => b.lastSeen - a.lastSeen);

    const maxE2E = Math.max(1, ...stats.map((s) => s[E2E.key] || 0));
    const best = stats.filter((s) => s[E2E.key] != null).sort((a, b) => a[E2E.key] - b[E2E.key])[0];

    $("#setups").innerHTML = `
      <thead><tr>
        <th>Setup</th><th class="num">Turns</th><th>Heard (e2e)</th>
        ${STAGES.map((s) => `<th class="num">${s.label}</th>`).join("")}
        <th class="num">STT text</th><th class="num">e2e p90</th><th>Last used</th>
      </tr></thead>
      <tbody>${stats.map((s) => `
        <tr style="cursor:pointer" data-setup="${esc(s.setup)}" title="Click to filter the dashboard to this setup">
          <td class="setup-name">
            <div><span class="role">STT</span>${esc(s.last.stt_model || "?")}</div>
            <div><span class="role">LLM</span>${esc(s.last.llm_model || "?")}</div>
            <div><span class="role">TTS</span>${esc(s.last.tts_model || "?")}</div>
          </td>
          <td class="num">${s.n}</td>
          <td style="white-space:nowrap"><span class="inline-bar" style="width:${((s[E2E.key] || 0) / maxE2E) * 90}px"></span>${fmtMs(s[E2E.key])}${best === s && stats.length > 1 ? `<span class="badge">fastest</span>` : ""}</td>
          ${STAGES.map((st) => `<td class="num">${fmtMs(s[st.key])}</td>`).join("")}
          <td class="num">${fmtMs(s.transcription_delay)}</td>
          <td class="num">${fmtMs(s.p90)}</td>
          <td class="muted" style="white-space:nowrap">${fmtTime(s.lastSeen)}</td>
        </tr>`).join("")}
      </tbody>`;
    $("#setups").querySelectorAll("tr[data-setup]").forEach((tr) =>
      tr.addEventListener("click", () => { $("#f-setup").value = tr.dataset.setup; renderMetrics(); })
    );
  }

  function renderRecent(rows) {
    const recent = [...rows].reverse().slice(0, 50);
    $("#recent").innerHTML = `
      <thead><tr>
        <th>Time</th><th>You said</th><th>Agent said</th><th class="num">Heard</th>
        ${STAGES.map((s) => `<th class="num">${s.label}</th>`).join("")}
        <th class="num">STT text</th>
      </tr></thead>
      <tbody>${recent.map((r) => `
        <tr title="${esc(r.setup)}">
          <td class="muted" style="white-space:nowrap">${fmtTime(r.created_at)}</td>
          <td class="clip" title="${esc(r.user_text)}">${r.user_text ? esc(r.user_text) : `<span class="muted">Greeting</span>`}</td>
          <td class="clip" title="${esc(r.agent_text)}">${esc(r.agent_text)}${r.interrupted ? ` <span class="muted">(interrupted)</span>` : ""}</td>
          <td class="num"><strong>${fmtMs(r.e2e_latency)}</strong></td>
          ${STAGES.map((s) => `<td class="num">${fmtMs(r[s.key])}</td>`).join("")}
          <td class="num">${fmtMs(r.transcription_delay)}</td>
        </tr>`).join("")}
      </tbody>`;
  }

  $("#f-setup").addEventListener("change", renderMetrics);
  $("#f-limit").addEventListener("change", renderMetrics);

  // refresh the dashboard while it's open
  metricsTimer = setInterval(() => {
    if (!$("#view-metrics").hidden && document.visibilityState === "visible") loadMetrics();
  }, 10000);

  // re-colour the chart when the OS theme flips
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (chart) { chart.destroy(); chart = null; }
    if (!$("#view-metrics").hidden) renderMetrics();
  });

  if (!LK) hint("Couldn't load the LiveKit client library. Check your internet connection.", true);
})();
