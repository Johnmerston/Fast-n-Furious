/* Fast n Furious · One Last Ride
 * Static client for the Cloudflare relay Worker.
 * Presets: John = read aloud + hands-free 10s voice replies; Sandhra = keyboard + text.
 */
(() => {
  "use strict";

  const CONFIG = window.APP_CONFIG || {};
  const WORKER_URL = String(CONFIG.WORKER_URL || "").replace(/\/+$/, "");
  const WS_URL = WORKER_URL.replace(/^http/i, "ws");

  const RIDE_RECORD_SECONDS = 10;
  const ROOM_RE = /^[A-Z0-9]{4,12}$/;
  const MAX_TEXT = 500;

  const PRESETS = {
    John: { readAloud: true, autoReply: true, voiceURI: "" },
    Sandhra: { readAloud: false, autoReply: false, voiceURI: "" },
  };

  const ROLE_COPY = {
    John: "Ride mode preset: Sandhra's texts are read into your AirPods, then the mic opens for 10 seconds so you can reply by voice. Her phone gets a transcript plus your original clip.",
    Sandhra: "Text preset: type as usual. John hears your texts in his earphones; his replies arrive here as a transcript plus his original voice recording.",
  };

  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const LS = {
    get(key, fallback) {
      try {
        const raw = localStorage.getItem(key);
        return raw == null ? fallback : JSON.parse(raw);
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(key, JSON.stringify(value));
      } catch {}
    },
    del(key) {
      try {
        localStorage.removeItem(key);
      } catch {}
    },
  };

  /* ------------------------------- State ------------------------------- */

  function makeDeviceId() {
    let id = LS.get("fnf_device_v1", "");
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
      id = crypto.randomUUID();
      LS.set("fnf_device_v1", id);
    }
    return id;
  }

  const state = {
    deviceId: makeDeviceId(),
    view: "join",
    name: null,
    room: null,
    prefs: { ...PRESETS.John },
    ws: null,
    wsOpen: false,
    reconnectAttempt: 0,
    reconnectTimer: null,
    lastId: 0,
    messages: new Map(),
    outbox: [],
    presence: [],
    audioPlayer: { audio: null, btn: null, bar: null, raf: 0 },
  };

  const ride = {
    active: false,
    session: 0,
    loopRunning: false,
    queue: [],
    wakeLock: null,
    rec: null,
    finishCountdown: null,
    finishSpeak: null,
    noticeTimer: null,
    lastBeepSecond: 0,
    currentUtter: null,
    looseUtter: null,
  };

  /* -------------------------- Profile / storage -------------------------- */

  function sanitizePrefs(raw, base) {
    const p = { ...base, ...(raw || {}) };
    return {
      readAloud: Boolean(p.readAloud),
      autoReply: Boolean(p.autoReply) && Boolean(p.readAloud),
      voiceURI: typeof p.voiceURI === "string" ? p.voiceURI : "",
    };
  }

  function loadSavedProfile() {
    const saved = LS.get("fnf_profile_v1", null);
    if (!saved || typeof saved !== "object") return null;
    if (!PRESETS[saved.name]) return null;
    if (!ROOM_RE.test(String(saved.room || ""))) return null;
    return {
      name: saved.name,
      room: String(saved.room),
      prefs: sanitizePrefs(saved.prefs, PRESETS[saved.name]),
    };
  }

  function currentPrefs() {
    return state.prefs;
  }

  function saveProfile() {
    if (!state.name || !state.room) return;
    LS.set("fnf_profile_v1", {
      name: state.name,
      room: state.room,
      prefs: state.prefs,
    });
  }

  function saveOutbox() {
    if (!state.room) return;
    LS.set("fnf_outbox_v1", { room: state.room, items: state.outbox });
  }

  /* ------------------------------- Audio UI ------------------------------- */

  let audioCtx = null;
  let toastTimer = null;
  let cachedVoices = [];

  function ensureAudio() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
      return audioCtx;
    } catch {
      return null;
    }
  }

  function playTone(freq = 880, dur = 0.12, gainPeak = 0.16) {
    const ctx = ensureAudio();
    if (!ctx) return;
    try {
      const t0 = ctx.currentTime;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, t0);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gainPeak), t0 + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + dur + 0.04);
    } catch {}
  }

  function toast(text, ms = 2600) {
    const el = $("toast");
    if (!el) return;
    el.textContent = text;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), ms);
  }

  /* --------------------------------- TTS --------------------------------- */

  function refreshVoices() {
    try {
      cachedVoices = (window.speechSynthesis && window.speechSynthesis.getVoices()) || [];
    } catch {
      cachedVoices = [];
    }
    populateVoiceSelect();
    return cachedVoices;
  }

  function pickVoice() {
    if (!cachedVoices.length) refreshVoices();
    const voices = cachedVoices;
    if (!voices.length) return null;
    if (state.prefs && state.prefs.voiceURI) {
      const chosen = voices.find((v) => v.voiceURI === state.prefs.voiceURI);
      if (chosen) return chosen;
    }
    const norm = (v) => String(v.lang || "").toLowerCase().replace("_", "-");
    const order = ["en-in", "en-gb", "en-us", "en-au"];
    for (const code of order) {
      const hit = voices.find((v) => norm(v) === code);
      if (hit) return hit;
    }
    return voices.find((v) => norm(v).startsWith("en")) || voices[0] || null;
  }

  function populateVoiceSelect() {
    const sel = $("voice-select");
    if (!sel) return;
    const current = state.prefs ? state.prefs.voiceURI : "";
    const en = cachedVoices
      .filter((v) => /^en([-_]|$)/i.test(String(v.lang || "")))
      .slice()
      .sort((a, b) => String(a.lang).localeCompare(String(b.lang)) || String(a.name).localeCompare(String(b.name)));
    const seen = new Set();
    const frag = document.createDocumentFragment();
    const auto = document.createElement("option");
    auto.value = "";
    auto.textContent = "Auto (best English voice)";
    frag.append(auto);
    for (const v of en) {
      if (!v.voiceURI || seen.has(v.voiceURI)) continue;
      seen.add(v.voiceURI);
      const opt = document.createElement("option");
      opt.value = v.voiceURI;
      opt.textContent = `${v.name} (${v.lang})`;
      frag.append(opt);
    }
    sel.replaceChildren(frag);
    sel.value = Array.from(sel.options).some((o) => o.value === current) ? current : "";
  }

  function makeUtterance(text) {
    const u = new SpeechSynthesisUtterance(text);
    const v = pickVoice();
    if (v) u.voice = v;
    u.lang = (v && v.lang) || "en-IN";
    u.rate = 1.02;
    u.pitch = 1;
    u.volume = 1;
    return u;
  }

  // Must be called synchronously inside a user gesture. Safari grants one gesture unlock.
  function primeSpeech(extraPhrase) {
    const synth = window.speechSynthesis;
    if (!synth || typeof SpeechSynthesisUtterance === "undefined") return;
    try {
      const u = makeUtterance("Ride mode ready." + (extraPhrase ? " " + extraPhrase : ""));
      ride.looseUtter = u;
      synth.speak(u);
    } catch {}
    setTimeout(refreshVoices, 250);
  }

  function splitForTts(text) {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (!clean) return [];
    if (clean.length <= 180) return [clean];
    const sentences = clean.match(/[^.!?…]+[.!?…]+|[^.!?…]+$/g) || [clean];
    const chunks = [];
    let cur = "";
    const push = () => {
      const t = cur.trim();
      if (t) chunks.push(t);
      cur = "";
    };
    for (let s of sentences) {
      s = s.trim();
      while (s.length > 180) {
        let cut = s.lastIndexOf(" ", 170);
        if (cut < 70) cut = 170;
        if (cur) push();
        chunks.push(s.slice(0, cut).trim());
        s = s.slice(cut).trim();
      }
      if (!s) continue;
      if ((cur + " " + s).trim().length > 180) push();
      cur = cur ? cur + " " + s : s;
    }
    push();
    return chunks.filter(Boolean);
  }

  // Loose read-aloud (chat view, not Ride Mode).
  function speakSimple(text) {
    const synth = window.speechSynthesis;
    if (!synth) return;
    const chunks = splitForTts(text);
    if (!chunks.length) return;
    try {
      synth.cancel();
    } catch {}
    let i = 0;
    const next = () => {
      if (i >= chunks.length) {
        ride.looseUtter = null;
        return;
      }
      const u = makeUtterance(chunks[i++]);
      ride.looseUtter = u;
      let moved = false;
      const go = () => {
        if (moved) return;
        moved = true;
        setTimeout(next, 60);
      };
      u.onend = go;
      u.onerror = go;
      try {
        synth.speak(u);
      } catch {
        go();
      }
    };
    setTimeout(next, 110); // let cancel settle
  }

  // Ride-mode speech: reads one message chunk by chunk, resolves when fully read out.
  function speakRideText(text, session) {
    return new Promise((resolve) => {
      const synth = window.speechSynthesis;
      const chunks = splitForTts(text);
      if (!synth || typeof SpeechSynthesisUtterance === "undefined" || !chunks.length) {
        return resolve();
      }
      let i = 0;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (ride.finishSpeak === finish) ride.finishSpeak = null;
        resolve();
      };
      ride.finishSpeak = finish;
      try {
        synth.cancel();
      } catch {}
      const startNext = () => {
        if (done) return;
        if (!isRide(session)) return finish();
        if (i >= chunks.length) {
          setTimeout(finish, 150);
          return;
        }
        const u = makeUtterance(chunks[i++]);
        ride.currentUtter = u;
        let advanced = false;
        let safety = null;
        const advance = () => {
          if (advanced) return;
          advanced = true;
          clearTimeout(safety);
          setTimeout(startNext, 80);
        };
        u.onend = advance;
        u.onerror = advance;
        // Generous fallback in case Safari never fires onend.
        safety = setTimeout(advance, Math.max(3000, u.text.length * 95 + 1800));
        try {
          synth.speak(u);
        } catch {
          advance();
        }
      };
      // Safari hates cancel() followed by an immediate speak(); give it a beat.
      setTimeout(startNext, 95);
    });
  }

  /* --------------------------- Web Audio tones --------------------------- */

  function stopStream(stream) {
    try {
      stream && stream.getTracks().forEach((t) => t.stop());
    } catch {}
  }

  /* ------------------------------- WAV maker ------------------------------- */

  function writeAscii(view, offset, str) {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  }

  async function blobToWav16k(blob) {
    const ctx = ensureAudio();
    if (!ctx) throw new Error("no audio context");
    const input = await blob.arrayBuffer();
    let decoded;
    try {
      decoded = await ctx.decodeAudioData(input.slice(0));
    } catch {
      decoded = await new Promise((res, rej) => {
        try {
          ctx.decodeAudioData(input.slice(0), res, rej);
        } catch (err) {
          rej(err);
        }
      });
    }
    const sr = decoded.sampleRate;
    const n = decoded.length;
    const chs = decoded.numberOfChannels;
    const mono = new Float32Array(n);
    for (let c = 0; c < chs; c++) {
      const d = decoded.getChannelData(c);
      for (let i = 0; i < n; i++) mono[i] += d[i] / chs;
    }
    let peak = 0;
    let sumSq = 0;
    for (let i = 0; i < n; i++) {
      const a = Math.abs(mono[i]);
      if (a > peak) peak = a;
      sumSq += mono[i] * mono[i];
    }
    const rms = Math.sqrt(sumSq / Math.max(1, n));

    const target = 16000;
    const ratio = sr / target;
    const outLen = Math.max(1, Math.floor(n / ratio));
    const pcm = new Int16Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const s = Math.floor(i * ratio);
      let e = Math.floor((i + 1) * ratio);
      if (e <= s) e = s + 1;
      if (e > n) e = n;
      let acc = 0;
      let cnt = 0;
      for (let j = s; j < e; j++) {
        acc += mono[j];
        cnt++;
      }
      let v = cnt ? acc / cnt : mono[s] || 0;
      if (v > 1) v = 1;
      else if (v < -1) v = -1;
      pcm[i] = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767);
    }
    const buf = new ArrayBuffer(44 + pcm.length * 2);
    const dv = new DataView(buf);
    writeAscii(dv, 0, "RIFF");
    dv.setUint32(4, 36 + pcm.length * 2, true);
    writeAscii(dv, 8, "WAVE");
    writeAscii(dv, 12, "fmt ");
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true);
    dv.setUint16(22, 1, true);
    dv.setUint32(24, target, true);
    dv.setUint32(28, target * 2, true);
    dv.setUint16(32, 2, true);
    dv.setUint16(34, 16, true);
    writeAscii(dv, 36, "data");
    dv.setUint32(40, pcm.length * 2, true);
    new Int16Array(buf, 44).set(pcm);
    const silent = (peak < 0.015 && rms < 0.004) || rms < 0.0018;
    return {
      wav: new Blob([buf], { type: "audio/wav" }),
      silent,
      peak,
      rms,
      durationMs: Math.round((outLen / target) * 1000),
    };
  }

  function arrayBufferToBase64(buf) {
    const bytes = new Uint8Array(buf);
    let bin = "";
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(bin);
  }

  function pickRecorderMime() {
    if (typeof MediaRecorder === "undefined") return "";
    const candidates = [
      "audio/mp4;codecs=mp4a.40.2",
      "audio/mp4",
      "audio/webm;codecs=opus",
      "audio/webm",
      "audio/ogg;codecs=opus",
    ];
    for (const c of candidates) {
      try {
        if (MediaRecorder.isTypeSupported(c)) return c;
      } catch {}
    }
    return "";
  }

  /* ----------------------------- WS: outbox ----------------------------- */

  function queueOutbox(payload) {
    state.outbox.push({ ...payload, inFlight: false });
    saveOutbox();
    flushOutbox();
  }

  function flushOutbox() {
    if (!state.wsOpen || !state.ws || state.ws.readyState !== 1) return;
    for (const item of state.outbox) {
      if (item.inFlight) continue;
      item.inFlight = true;
      try {
        state.ws.send(JSON.stringify(item));
      } catch {
        item.inFlight = false;
      }
    }
  }

  function removeOutbox(clientId) {
    if (!clientId) return;
    const before = state.outbox.length;
    state.outbox = state.outbox.filter((it) => it.clientId !== clientId);
    if (state.outbox.length !== before) saveOutbox();
  }

  function loadOutboxForRoom(room) {
    const saved = LS.get("fnf_outbox_v1", null);
    if (!saved || saved.room !== room || !Array.isArray(saved.items)) return [];
    return saved.items
      .filter((it) => it && (it.type === "text" || it.type === "voice") && it.clientId)
      .map((it) => ({ ...it, inFlight: false }));
  }

  /* ------------------------------ Rendering ------------------------------ */

  const messagesEl = () => $("messages");

  function formatTime(ts) {
    try {
      return new Date(ts).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
    } catch {
      return "";
    }
  }

  function formatDur(ms) {
    const s = Math.max(1, Math.round((Number(ms) || 0) / 1000));
    return `0:${String(s).padStart(2, "0")}`;
  }

  function scrollBottom() {
    const el = messagesEl();
    if (el) el.scrollTop = el.scrollHeight;
  }

  function emptyCopy() {
    if (state.name === "John") {
      return ["Waiting for Sandhra to text.", "Tap Start Ride Mode — her messages play in your AirPods, then the mic opens for 10 seconds."];
    }
    return ["No messages yet.", "Say something — it lands on John's phone right away."];
  }

  function ensureEmptyState() {
    const el = messagesEl();
    if (!el) return;
    const rows = el.querySelectorAll(".msg-row");
    const existing = el.querySelector(".empty");
    if (rows.length > 0) {
      if (existing) existing.remove();
      return;
    }
    if (existing) return;
    const box = document.createElement("div");
    box.className = "empty";
    const [a, b] = emptyCopy();
    const t1 = document.createElement("div");
    t1.className = "empty-title";
    t1.textContent = a;
    const t2 = document.createElement("div");
    t2.className = "empty-sub";
    t2.textContent = b;
    box.append(t1, t2);
    el.append(box);
  }

  function applyTranscript(el, m) {
    el.classList.remove("pending", "unavailable");
    if (m.status === "failed") {
      el.classList.add("unavailable");
      el.textContent = "Transcription unavailable — listen to the clip.";
    } else if (m.status === "done") {
      const t = String(m.transcript || "").trim();
      if (t) {
        el.textContent = t;
      } else {
        el.classList.add("unavailable");
        el.textContent = "No speech detected — listen to the clip.";
      }
    } else {
      el.classList.add("pending");
      el.textContent = "Transcribing…";
    }
  }

  function createVoiceBubble(m) {
    const bubble = document.createElement("div");
    bubble.className = "bubble voice";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "voice-play";
    btn.setAttribute("aria-label", "Play voice note");
    btn.textContent = "▶";
    btn.addEventListener("click", () => toggleVoice(m, btn, bar));

    const body = document.createElement("div");
    body.className = "voice-body";
    const top = document.createElement("div");
    top.className = "voice-top";
    const lbl = document.createElement("span");
    lbl.textContent = m.senderId === state.deviceId ? "Your voice note" : "Voice note";
    const dur = document.createElement("span");
    dur.className = "voice-dur";
    dur.textContent = formatDur(m.durationMs);
    top.append(lbl, dur);

    const prog = document.createElement("div");
    prog.className = "voice-progress";
    const bar = document.createElement("div");
    bar.className = "voice-progress-bar";
    prog.append(bar);

    const tr = document.createElement("div");
    tr.className = "voice-transcript";
    applyTranscript(tr, m);

    body.append(top, prog, tr);
    bubble.append(btn, body);
    return bubble;
  }

  function createMessageNode(m) {
    const row = document.createElement("div");
    const outgoing = m.senderId === state.deviceId;
    row.className = `msg-row ${outgoing ? "outgoing" : "incoming"} ${m.kind}`;
    row.dataset.key = `srv-${m.id}`;
    row.dataset.id = String(m.id);

    const meta = document.createElement("div");
    meta.className = "msg-meta";
    const who = document.createElement("span");
    who.textContent = outgoing ? "You" : m.senderName || "Guest";
    const time = document.createElement("span");
    time.textContent = formatTime(m.ts);
    meta.append(who, time);
    row.append(meta);

    if (m.kind === "voice") {
      row.append(createVoiceBubble(m));
    } else {
      const bubble = document.createElement("div");
      bubble.className = "bubble";
      bubble.textContent = m.text || "";
      row.append(bubble);
    }
    return row;
  }

  function createPendingTextNode(item) {
    const row = document.createElement("div");
    row.className = "msg-row outgoing text pending";
    row.dataset.key = `pending-${item.clientId}`;
    const meta = document.createElement("div");
    meta.className = "msg-meta";
    const who = document.createElement("span");
    who.textContent = "You";
    const st = document.createElement("span");
    st.className = "pending-tag";
    st.textContent = state.wsOpen ? "Sending…" : "Queued…";
    meta.append(who, st);
    const bubble = document.createElement("div");
    bubble.className = "bubble";
    bubble.textContent = item.text || "";
    row.append(meta, bubble);
    return row;
  }

  function updatePendingTags() {
    const el = messagesEl();
    if (!el) return;
    el.querySelectorAll(".pending-tag").forEach((tag) => {
      tag.textContent = state.wsOpen ? "Sending…" : "Queued…";
    });
  }

  function removePendingNode(clientId) {
    const el = messagesEl();
    if (!el) return;
    const node = el.querySelector(`[data-key="pending-${clientId}"]`);
    if (node) node.remove();
  }

  function appendMessage(m) {
    const el = messagesEl();
    if (!el) return;
    el.querySelector(".empty")?.remove();
    el.append(createMessageNode(m));
    scrollBottom();
  }

  function addServerMessage(m, isNew) {
    if (state.messages.has(m.id)) return;
    state.messages.set(m.id, m);
    if (Number(m.id) > state.lastId) state.lastId = Number(m.id);

    if (m.clientId) {
      removeOutbox(m.clientId);
      removePendingNode(m.clientId);
    }
    appendMessage(m);
    if (isNew) onIncomingMessage(m);
  }

  function handleUpdate(data) {
    const m = state.messages.get(Number(data.id));
    if (!m) return;
    m.transcript = data.transcript ?? null;
    m.status = data.status || "failed";
    const el = messagesEl();
    const row = el && el.querySelector(`[data-key="srv-${m.id}"]`);
    if (!row) return;
    const tr = row.querySelector(".voice-transcript");
    if (tr) {
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 160;
      applyTranscript(tr, m);
      if (nearBottom) scrollBottom();
    }
  }

  /* ------------------------------- Playback ------------------------------- */

  function stopPlayer() {
    const p = state.audioPlayer;
    if (p.raf) cancelAnimationFrame(p.raf);
    if (p.audio) {
      try {
        p.audio.pause();
      } catch {}
    }
    if (p.btn) p.btn.textContent = "▶";
    if (p.bar) p.bar.style.width = "0%";
    state.audioPlayer = { audio: null, btn: null, bar: null, raf: 0 };
  }

  function toggleVoice(m, btn, bar) {
    if (!m.hasAudio) {
      toast("This voice note has no clip.");
      return;
    }
    const p = state.audioPlayer;
    if (p.audio && p.btn === btn) {
      if (p.audio.paused) {
        p.audio.play().then(() => (btn.textContent = "⏸")).catch(() => toast("Couldn't play voice note."));
      } else {
        p.audio.pause();
        btn.textContent = "▶";
      }
      return;
    }
    stopPlayer();
    const url = `${WORKER_URL}/audio/${encodeURIComponent(state.room)}/${m.id}`;
    const audio = new Audio();
    audio.preload = "auto";
    audio.playsInline = true;
    audio.src = url;

    const cur = state.audioPlayer;
    state.audioPlayer = { audio, btn, bar, raf: 0 };

    const paint = () => {
      const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (m.durationMs || 1000) / 1000;
      bar.style.width = `${Math.max(0, Math.min(100, (audio.currentTime / dur) * 100))}%`;
      state.audioPlayer.raf = requestAnimationFrame(paint);
    };

    audio.addEventListener("ended", () => {
      if (state.audioPlayer.audio !== audio) return;
      btn.textContent = "▶";
      bar.style.width = "0%";
      if (state.audioPlayer.raf) cancelAnimationFrame(state.audioPlayer.raf);
      state.audioPlayer = { audio: null, btn: null, bar: null, raf: 0 };
    });
    audio.addEventListener("play", () => {
      btn.textContent = "⏸";
      if (state.audioPlayer.audio === audio) {
        if (state.audioPlayer.raf) cancelAnimationFrame(state.audioPlayer.raf);
        paint();
      }
    });
    audio.addEventListener("pause", () => {
      btn.textContent = "▶";
      if (state.audioPlayer.audio === audio && state.audioPlayer.raf) {
        cancelAnimationFrame(state.audioPlayer.raf);
        state.audioPlayer.raf = 0;
      }
    });
    audio.addEventListener("error", () => {
      if (state.audioPlayer.audio === audio) {
        toast("Couldn't play voice note.");
        state.audioPlayer = { audio: null, btn: null, bar: null, raf: 0 };
        btn.textContent = "▶";
        bar.style.width = "0%";
      }
    });

    // Called synchronously inside the tap, so iOS allows playback.
    audio.play().catch(() => {
      if (state.audioPlayer.audio === audio) {
        toast("Couldn't play voice note.");
        state.audioPlayer = { audio: null, btn: null, bar: null, raf: 0 };
        btn.textContent = "▶";
      }
    });
  }

  /* ------------------------------- Presets UI ------------------------------- */

  function updateJoinPreview(role) {
    const el = $("preset-preview");
    if (!el) return;
    el.textContent = role ? ROLE_COPY[role] : "Pick a name — the right ride preset sets itself up.";
    el.classList.toggle("active", Boolean(role));
    el.dataset.role = role || "";
    document.querySelectorAll(".role-card").forEach((card) => {
      const selected = card.dataset.role === role;
      card.classList.toggle("selected", selected);
      card.setAttribute("aria-pressed", selected ? "true" : "false");
    });
  }

  let selectedRole = null;

  function refreshJoinView() {
    const saved = loadSavedProfile();
    const box = $("continue-box");
    const cont = $("continue-btn");
    const codeInput = $("code-input");
    if (saved) {
      box.classList.remove("hidden");
      cont.textContent = `Continue as ${saved.name} · ${saved.room}`;
      selectedRole = saved.name;
      if (codeInput) codeInput.value = saved.room;
    } else {
      box.classList.add("hidden");
      cont.textContent = "";
      selectedRole = null;
      if (!state.room) {
        codeInput.value = "";
      }
    }
    updateJoinPreview(selectedRole);
  }

  function setJoinError(text) {
    const el = $("join-error");
    if (el) el.textContent = text || "";
  }

  function showJoinView() {
    state.view = "join";
    $("join-view").classList.remove("hidden");
    $("chat-view").classList.add("hidden");
    $("settings-modal").classList.add("hidden");
    $("ride-overlay").classList.add("hidden");
    refreshJoinView();
    setJoinError("");
  }

  /* ------------------------------- Room enter ------------------------------- */

  function applyPrefsFromChoice(name, fromSaved) {
    if (fromSaved) return sanitizePrefs(fromSaved, PRESETS[name]);
    return { ...PRESETS[name] };
  }

  function enterRoom(name, room, options = {}) {
    if (!PRESETS[name]) return;
    room = String(room || "").trim().toUpperCase();
    if (!ROOM_RE.test(room)) {
      setJoinError("Room code must be 4–12 letters or numbers.");
      return;
    }
    if (!WORKER_URL) {
      setJoinError("Relay URL is missing — deploy the Worker and set config.js.");
      return;
    }

    const saved = loadSavedProfile();
    const reuse = options.reuse || (saved && saved.name === name);
    const prefs = reuse ? applyPrefsFromChoice(name, saved ? saved.prefs : null) : { ...PRESETS[name] };

    leaveRoomSession({ silent: true });

    state.name = name;
    state.room = room;
    state.prefs = prefs;
    state.view = "chat";
    state.lastId = 0;
    state.messages = new Map();
    state.presence = [];
    state.reconnectAttempt = 0;
    state.outbox = loadOutboxForRoom(room);

    saveProfile();

    $("join-view").classList.add("hidden");
    $("chat-view").classList.remove("hidden");
    $("settings-modal").classList.add("hidden");
    $("ride-overlay").classList.add("hidden");

    $("room-label").textContent = room;
    $("ride-banner").classList.toggle("hidden", name !== "John");
    $("composer").classList.remove("hidden");
    $("ride-last-text").textContent = "—";

    messagesEl().replaceChildren();
    ensureEmptyState();
    setConn("connecting");

    // Render queued outgoing texts from a previous page instance.
    for (const item of state.outbox) {
      if (item.type === "text") messagesEl().append(createPendingTextNode(item));
    }
    if (state.outbox.length) scrollBottom();

    // One user gesture: prime Safari's speech session and audio context if this preset reads aloud.
    ensureAudio();
    if (state.prefs.readAloud) {
      primeSpeech("Connected.");
    }

    connectWS(true);
    refreshPresenceFromState();
  }

  function leaveRoomSession({ silent } = {}) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
    if (state.ws) {
      try {
        state.ws.onclose = null;
        state.ws.onerror = null;
        state.ws.onmessage = null;
        state.ws.close();
      } catch {}
    }
    state.ws = null;
    state.wsOpen = false;
    stopRideMode({ keepState: true });
    stopPlayer();
    try {
      window.speechSynthesis && window.speechSynthesis.cancel();
    } catch {}
    if (!silent) {
      state.room = null;
      state.name = null;
      state.messages = new Map();
      state.outbox = [];
    }
  }

  /* ------------------------------- WebSocket ------------------------------- */

  function setConn(status) {
    const dot = $("conn-dot");
    const label = $("conn-label");
    if (!dot || !label) return;
    dot.classList.remove("ok", "connecting", "bad");
    if (status === "ok") {
      dot.classList.add("ok");
      label.textContent = "Live";
    } else if (status === "reconnecting") {
      dot.classList.add("connecting");
      label.textContent = "Reconnecting…";
    } else if (status === "bad") {
      dot.classList.add("bad");
      label.textContent = "Offline";
    } else {
      dot.classList.add("connecting");
      label.textContent = "Connecting…";
    }
    updatePendingTags();
  }

  function connectWS(initial) {
    if (!state.room || !WORKER_URL) return;
    clearTimeout(state.reconnectTimer);
    const old = state.ws;
    if (old) {
      try {
        old.onclose = null;
        old.onerror = null;
        old.onmessage = null;
        old.close();
      } catch {}
    }
    state.wsOpen = false;
    const room = state.room;
    const after = initial ? 0 : state.lastId;
    const url = `${WS_URL}/ws?room=${encodeURIComponent(room)}&device=${encodeURIComponent(state.deviceId)}&name=${encodeURIComponent(state.name)}&after=${after}`;
    let ws;
    try {
      ws = new WebSocket(url);
    } catch {
      scheduleReconnect();
      return;
    }
    state.ws = ws;

    ws.onopen = () => {
      if (state.ws !== ws) return;
      state.wsOpen = true;
      state.reconnectAttempt = 0;
      setConn("ok");
      flushOutbox();
    };
    ws.onmessage = (ev) => {
      if (state.ws !== ws) return;
      let data;
      try {
        data = JSON.parse(ev.data);
      } catch {
        return;
      }
      handleWS(data);
    };
    ws.onerror = () => {
      try {
        ws.close();
      } catch {}
    };
    ws.onclose = () => {
      if (state.ws !== ws) return;
      state.wsOpen = false;
      state.ws = null;
      for (const it of state.outbox) it.inFlight = false;
      if (state.room === room) {
        setConn("reconnecting");
        scheduleReconnect();
      }
    };
  }

  function scheduleReconnect() {
    clearTimeout(state.reconnectTimer);
    const delays = [400, 800, 1500, 2500, 4000];
    const wait = delays[Math.min(state.reconnectAttempt, delays.length - 1)];
    state.reconnectAttempt++;
    state.reconnectTimer = setTimeout(() => {
      if (state.room) connectWS(false);
    }, wait);
  }

  function handleWS(data) {
    if (!data || typeof data !== "object") return;
    if (data.type === "history") {
      const list = Array.isArray(data.messages) ? data.messages : [];
      for (const m of list) addServerMessage(m, false);
      scrollBottom();
      ensureEmptyState();
    } else if (data.type === "message") {
      if (data.message) addServerMessage(data.message, true);
    } else if (data.type === "update") {
      handleUpdate(data);
    } else if (data.type === "presence") {
      state.presence = Array.isArray(data.devices) ? data.devices : [];
      refreshPresenceFromState();
    } else if (data.type === "error") {
      handleServerError(data);
    }
  }

  function handleServerError(data) {
    const id = data.clientId;
    if (id) {
      removeOutbox(id);
      removePendingNode(id);
      ensureEmptyState();
    }
    toast(data.error || "Couldn't send that.");
  }

  function refreshPresenceFromState() {
    const me = state.name;
    const partner = me === "John" ? "Sandhra" : "John";
    const others = state.presence.filter((d) => String(d.name || "").toLowerCase() === partner.toLowerCase());
    const here = others.length > 0;
    const label = $("presence-label");
    if (label) label.textContent = here ? `${partner} is here` : `Waiting for ${partner}…`;
    const ridePill = $("ride-online");
    if (ridePill) ridePill.textContent = here ? `${partner} is here` : `Waiting for ${partner}…`;
  }

  /* ------------------------------ Sending text ------------------------------ */

  function sendText(text) {
    const clean = String(text || "").trim().slice(0, MAX_TEXT);
    if (!clean || !state.room) return;
    const item = { type: "text", clientId: crypto.randomUUID(), text: clean, ts: Date.now(), inFlight: false };
    state.outbox.push(item);
    saveOutbox();
    messagesEl().querySelector(".empty")?.remove();
    messagesEl().append(createPendingTextNode(item));
    scrollBottom();
    flushOutbox();
  }

  function updateSendButton() {
    const input = $("msg-input");
    const btn = $("send-btn");
    if (!input || !btn) return;
    btn.disabled = !input.value.trim();
  }

  /* -------------------------------- Incoming -------------------------------- */

  function onIncomingMessage(m) {
    if (m.senderId === state.deviceId) return;
    if (m.kind === "text") {
      $("ride-last-text").textContent = m.text || "—";
      if (ride.active && state.prefs.readAloud) {
        ride.queue.push(m);
        startRideLoop();
        return;
      }
      if (state.prefs.readAloud && !document.hidden) {
        speakSimple(m.text);
      }
    }
  }

  /* -------------------------------- Ride Mode -------------------------------- */

  function isRide(session) {
    return ride.active && ride.session === session;
  }

  function setRideState(stateName, opts = {}) {
    const overlay = $("ride-overlay");
    if (!overlay) return;
    overlay.dataset.state = stateName;
    const icon = $("ride-icon");
    const count = $("ride-count");
    const headline = $("ride-headline");
    const sub = $("ride-sub");
    const defaults = {
      listening: ["🎧", "Listening", "Sandhra's messages will play in your earphones. Her text appears here too."],
      reading: ["🔊", "Reading her message", "Listen up — the mic opens right after she finishes."],
      arming: ["🎙", "Opening the mic…", "Get ready to reply."],
      recording: ["🎙", "SPEAK NOW", "Your reply sends automatically when the countdown ends."],
      processing: ["⏳", "Preparing your reply", "Turning your recording into a voice note…"],
      sending: ["📤", "Sending…", "Your voice note is on its way with a transcript."],
      sent: ["✓", "Reply sent", "Waiting for her next message."],
      notice: ["🎧", opts.headline || "Listening", opts.sub || "Waiting for Sandhra's next message."],
      error: ["⚠️", opts.headline || "Mic problem", opts.sub || "Allow the microphone for this site in Safari, then restart Ride Mode."],
    };
    const [defaultIcon, h, s] = defaults[stateName] || defaults.listening;
    if (icon) {
      icon.textContent = opts.icon || defaultIcon;
      icon.classList.toggle("big-icon", !["✓"].includes(opts.icon || defaultIcon));
    }
    if (count) count.textContent = stateName === "recording" ? count.textContent || "10" : "";
    if (headline) headline.textContent = opts.headline || h;
    if (sub) sub.textContent = opts.sub || s;
  }

  function updateRideCountdown(remainingMs, durationSec) {
    const C = 2 * Math.PI * 96;
    const ring = $("ring-progress");
    if (ring) {
      const frac = Math.max(0, Math.min(1, remainingMs / (durationSec * 1000)));
      ring.style.strokeDasharray = `${C}`;
      ring.style.strokeDashoffset = `${C * (1 - frac)}`;
    }
    const count = $("ride-count");
    if (count) count.textContent = String(Math.max(1, Math.ceil(remainingMs / 1000)));
  }

  async function acquireWakeLock() {
    try {
      if (!("wakeLock" in navigator) || ride.wakeLock) return;
      const lock = await navigator.wakeLock.request("screen");
      ride.wakeLock = lock;
      lock.addEventListener("release", () => {
        if (ride.wakeLock === lock) ride.wakeLock = null;
      });
    } catch {}
  }

  function releaseWakeLock() {
    try {
      ride.wakeLock && ride.wakeLock.release();
    } catch {}
    ride.wakeLock = null;
  }

  function showRideError(headline, sub) {
    setRideState("error", { headline, sub });
    clearTimeout(ride.noticeTimer);
    ride.noticeTimer = setTimeout(() => {
      if (ride.active && !ride.loopRunning) setRideState("listening");
    }, 4500);
  }

  function flashRideNotice(text) {
    setRideState("notice", { headline: text, icon: "🔇" });
    clearTimeout(ride.noticeTimer);
    ride.noticeTimer = setTimeout(() => {
      if (ride.active && !ride.loopRunning) setRideState("listening");
    }, 1600);
  }

  async function startRideMode() {
    if (!state.room || ride.active) return;
    const overlay = $("ride-overlay");
    if (!overlay) return;

    // Force the preset on for Ride Mode.
    state.prefs.readAloud = true;
    state.prefs.autoReply = true;
    saveProfile();

    ride.active = true;
    ride.session++;
    ride.loopRunning = false;
    ride.queue = [];
    ride.rec = null;

    ensureAudio();
    try {
      playTone(660, 0.08, 0.1);
    } catch {}
    // Prime speech synthesis inside this user gesture (audible confirmation).
    primeSpeech("Waiting for Sandhra.");

    overlay.classList.remove("hidden");
    setRideState("listening");
    updateRideCountdown(0, RIDE_RECORD_SECONDS);
    $("ride-last-text").textContent = "—";
    refreshPresenceFromState();

    acquireWakeLock();

    // Ask for the mic once while the gesture is fresh & pre-authorize it.
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error("no mediaDevices");
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      stopStream(s);
    } catch (err) {
      if (ride.active) {
        showRideError(
          "Mic permission",
          "Allow the microphone for this site in Safari (tap “aA” → Website Settings), then tap End and Start Ride Mode again."
        );
      }
    }
  }

  function stopRideMode({ keepState } = {}) {
    const wasActive = ride.active;
    ride.active = false;
    ride.session++;
    ride.queue = [];
    clearTimeout(ride.noticeTimer);
    const rec = ride.rec;
    ride.rec = null;
    if (rec) {
      rec.aborted = true;
      try {
        if (rec.recorder && rec.recorder.state !== "inactive") rec.recorder.stop();
      } catch {}
      stopStream(rec.stream);
    }
    try {
      if (wasActive) ride.finishCountdown && ride.finishCountdown();
    } catch {}
    try {
      if (wasActive) ride.finishSpeak && ride.finishSpeak();
    } catch {}
    ride.finishCountdown = null;
    ride.finishSpeak = null;
    try {
      window.speechSynthesis && window.speechSynthesis.cancel();
    } catch {}
    releaseWakeLock();
    const overlay = $("ride-overlay");
    if (overlay) overlay.classList.add("hidden");
    setRideState("listening");
    if (!keepState) {
      ride.loopRunning = false;
    }
  }

  function startRideLoop() {
    if (!ride.active || ride.loopRunning) return;
    ride.loopRunning = true;
    const session = ride.session;

    (async () => {
      try {
        while (isRide(session) && ride.queue.length) {
          // Let quick bursts of texts arrive so they are read as one batch.
          await sleep(620);
          if (!isRide(session)) break;
          if (!ride.queue.length) continue;

          const batch = ride.queue.splice(0, ride.queue.length);
          setRideState("reading");
          for (const m of batch) {
            if (!isRide(session)) break;
            if (m.kind === "text") await speakRideText(m.text, session);
          }
          if (!isRide(session)) break;

          // If more messages arrived while speaking, read those before opening the mic.
          if (ride.queue.length) continue;
          await sleep(220);
          if (!isRide(session)) break;
          if (ride.queue.length) continue;

          await rideRecordWindow(session);
        }
      } catch (err) {
        if (isRide(session)) {
          showRideError("Something went wrong", "Tap End, then Start Ride Mode again.");
        }
      } finally {
        if (ride.session === session) {
          ride.loopRunning = false;
          if (ride.active) setRideState("listening");
        }
      }
    })();
  }

  async function rideRecordWindow(session) {
    if (!isRide(session)) return;
    setRideState("arming");

    let stream;
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error("no mediaDevices");
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (err) {
      if (isRide(session)) {
        showRideError(
          "Mic unavailable",
          "Allow the microphone for this site in Safari (tap “aA” → Website Settings), then restart Ride Mode."
        );
      }
      return;
    }
    if (!isRide(session)) {
      stopStream(stream);
      return;
    }

    let recorder;
    const preferred = pickRecorderMime();
    try {
      recorder = preferred ? new MediaRecorder(stream, { mimeType: preferred }) : new MediaRecorder(stream);
    } catch {
      try {
        recorder = new MediaRecorder(stream);
      } catch {
        stopStream(stream);
        if (isRide(session)) showRideError("Recording unsupported", "This browser can't record audio here.");
        return;
      }
    }

    const chunks = [];
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size) chunks.push(e.data);
    };
    const stopped = new Promise((resolve) => {
      recorder.onstop = resolve;
    });

    const rec = { recorder, stream, aborted: false };
    ride.rec = rec;
    try {
      recorder.start(250);
    } catch {
      stopStream(stream);
      ride.rec = null;
      if (isRide(session)) showRideError("Couldn't record", "Tap End and try again.");
      return;
    }

    setRideState("recording");
    const durationSec = RIDE_RECORD_SECONDS;
    const start = performance.now();
    const deadline = start + durationSec * 1000;
    ride.lastBeepSecond = 0;
    updateRideCountdown(durationSec * 1000, durationSec);
    playTone(760, 0.07, 0.1);

    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      ride.finishCountdown = finish;
      const tick = () => {
        if (done) return;
        if (!isRide(session) || rec.aborted) return finish();
        const remaining = Math.max(0, deadline - performance.now());
        const whole = Math.ceil(remaining / 1000);
        if (whole !== ride.lastBeepSecond && whole <= 3 && whole >= 1) {
          ride.lastBeepSecond = whole;
          playTone(780, 0.045, 0.07);
        }
        if (remaining <= 0) {
          updateRideCountdown(0, durationSec);
          return finish();
        }
        updateRideCountdown(remaining, durationSec);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    if (ride.finishCountdown) ride.finishCountdown = null;

    const wasAborted = rec.aborted || !isRide(session);
    try {
      if (recorder.state !== "inactive") recorder.stop();
    } catch {}
    await Promise.race([stopped, sleep(1500)]);
    stopStream(stream);
    if (ride.rec === rec) ride.rec = null;
    if (wasAborted || !isRide(session)) return;

    playTone(520, 0.11, 0.12);

    let blob = null;
    try {
      blob = new Blob(chunks, { type: recorder.mimeType || preferred || "audio/mp4" });
    } catch {}
    if (!blob || blob.size < 500) {
      flashRideNotice("Nothing recorded");
      return;
    }

    setRideState("processing");
    let wav = null;
    try {
      wav = await blobToWav16k(blob);
    } catch {
      wav = null;
    }
    if (!isRide(session)) return;

    let payload;
    if (wav) {
      if (wav.silent) {
        flashRideNotice("Silence — no reply sent");
        return;
      }
      const audioB64 = arrayBufferToBase64(await wav.wav.arrayBuffer());
      payload = {
        type: "voice",
        clientId: crypto.randomUUID(),
        mime: "audio/wav",
        durationMs: wav.durationMs || durationSec * 1000,
        audio: audioB64,
      };
    } else {
      // Decode fallback: send the raw Safari recording (mp4/AAC) so the reply is never lost.
      try {
        const audioB64 = arrayBufferToBase64(await blob.arrayBuffer());
        payload = {
          type: "voice",
          clientId: crypto.randomUUID(),
          mime: String(blob.type || "audio/mp4").split(";")[0] || "audio/mp4",
          durationMs: durationSec * 1000,
          audio: audioB64,
        };
      } catch {
        flashRideNotice("Couldn't package recording");
        return;
      }
    }

    setRideState("sending");
    queueOutbox(payload);

    // Optimistic "sent" flash; the loop will return to Listening when it finishes.
    setRideState("sent");
    await sleep(1000);
  }

  /* --------------------------------- Settings --------------------------------- */

  function openSettings() {
    if (!state.room) return;
    $("settings-ident").textContent = `You're ${state.name} in room ${state.room}.`;
    $("pref-read").checked = Boolean(state.prefs.readAloud);
    $("pref-auto").checked = Boolean(state.prefs.autoReply);
    refreshVoices();
    $("settings-modal").classList.remove("hidden");
  }

  function closeSettings() {
    $("settings-modal").classList.add("hidden");
  }

  function commitPrefs() {
    state.prefs = sanitizePrefs(state.prefs, PRESETS[state.name] || PRESETS.John);
    saveProfile();
    $("pref-read").checked = state.prefs.readAloud;
    $("pref-auto").checked = state.prefs.autoReply;
  }

  function onToggleRead() {
    const checked = $("pref-read").checked;
    state.prefs.readAloud = checked;
    if (!checked) {
      state.prefs.autoReply = false;
      try {
        window.speechSynthesis && window.speechSynthesis.cancel();
      } catch {}
    } else {
      // This change event is a user gesture; unlock speech now.
      ensureAudio();
      primeSpeech("Read aloud on.");
    }
    commitPrefs();
  }

  function onToggleAuto() {
    const checked = $("pref-auto").checked;
    state.prefs.autoReply = checked;
    if (checked) {
      const wasRead = state.prefs.readAloud;
      state.prefs.readAloud = true;
      if (!wasRead) {
        ensureAudio();
        primeSpeech("Hands-free replies on.");
      }
    }
    commitPrefs();
  }

  function onVoiceChange() {
    const sel = $("voice-select");
    state.prefs.voiceURI = sel.value || "";
    saveProfile();
  }

  function onTestVoice() {
    const synth = window.speechSynthesis;
    if (!synth) {
      toast("Speech isn't supported here.");
      return;
    }
    ensureAudio();
    const wasSpeaking = Boolean(synth.speaking || synth.pending);
    if (wasSpeaking) {
      try {
        synth.cancel();
      } catch {}
    }
    const u = makeUtterance("Sandhra, it's John. See you at the toll plaza, chetta.");
    ride.looseUtter = u;
    const go = () => {
      try {
        synth.speak(u);
      } catch {
        toast("Couldn't speak.");
      }
    };
    // Safari wants the first speak directly inside the tap; only delay if we just cancelled.
    if (wasSpeaking) setTimeout(go, 110);
    else go();
  }

  /* ------------------------------ Join / Leave ------------------------------ */

  function tryJoinFromForm() {
    setJoinError("");
    if (!selectedRole) {
      setJoinError("Pick who you are first — John or Sandhra.");
      return;
    }
    const code = $("code-input").value.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!ROOM_RE.test(code)) {
      setJoinError("Room code must be 4–12 letters or numbers.");
      return;
    }
    const saved = loadSavedProfile();
    const reuse = Boolean(saved && saved.name === selectedRole && saved.room === code);
    enterRoom(selectedRole, code, { reuse });
  }

  function continueSaved() {
    const saved = loadSavedProfile();
    if (!saved) {
      refreshJoinView();
      return;
    }
    enterRoom(saved.name, saved.room, { reuse: true });
  }

  function changeRoom() {
    closeSettings();
    leaveRoomSession({ silent: false });
    state.view = "join";
    $("chat-view").classList.add("hidden");
    $("join-view").classList.remove("hidden");
    showJoinView();
  }

  function leaveRoomPermanently() {
    closeSettings();
    leaveRoomSession({ silent: false });
    LS.del("fnf_profile_v1");
    LS.del("fnf_outbox_v1");
    state.room = null;
    state.name = null;
    state.messages = new Map();
    state.outbox = [];
    $("chat-view").classList.add("hidden");
    $("join-view").classList.remove("hidden");
    showJoinView();
    selectedRole = null;
    refreshJoinView();
    updateJoinPreview(null);
    $("code-input").value = "";
  }

  /* --------------------------------- Events --------------------------------- */

  function bindEvents() {
    document.querySelectorAll(".role-card").forEach((card) => {
      card.addEventListener("click", () => {
        selectedRole = card.dataset.role;
        updateJoinPreview(selectedRole);
        setJoinError("");
        ensureAudio();
      });
    });

    const codeInput = $("code-input");
    codeInput.addEventListener("input", () => {
      const clean = codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
      if (codeInput.value !== clean) codeInput.value = clean;
      setJoinError("");
    });
    codeInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        tryJoinFromForm();
      }
    });

    $("enter-btn").addEventListener("click", tryJoinFromForm);
    $("continue-btn").addEventListener("click", continueSaved);

    const composer = $("composer");
    const msgInput = $("msg-input");
    msgInput.addEventListener("input", updateSendButton);
    msgInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        const text = msgInput.value.trim();
        if (!text) return;
        msgInput.value = "";
        updateSendButton();
        sendText(text);
      }
    });
    composer.addEventListener("submit", (e) => {
      e.preventDefault();
      const text = msgInput.value.trim();
      if (!text) return;
      msgInput.value = "";
      updateSendButton();
      sendText(text);
      msgInput.focus();
    });

    $("settings-btn").addEventListener("click", openSettings);
    $("settings-close").addEventListener("click", closeSettings);
    $("settings-modal").addEventListener("click", (e) => {
      if (e.target === $("settings-modal")) closeSettings();
    });
    $("pref-read").addEventListener("change", onToggleRead);
    $("pref-auto").addEventListener("change", onToggleAuto);
    $("voice-select").addEventListener("change", onVoiceChange);
    $("test-voice-btn").addEventListener("click", onTestVoice);
    $("change-room-btn").addEventListener("click", changeRoom);
    $("leave-btn").addEventListener("click", leaveRoomPermanently);

    $("start-ride-btn").addEventListener("click", () => {
      startRideMode();
    });
    $("ride-stop").addEventListener("click", () => {
      stopRideMode();
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        if (ride.active) {
          acquireWakeLock();
          ensureAudio();
        }
        if (state.room && !state.wsOpen) {
          connectWS(false);
        }
      }
    });

    // iOS Safari: the software keyboard overlays the layout viewport.
    // Track the visual viewport so the composer stays above the keyboard.
    if (window.visualViewport) {
      const vv = window.visualViewport;
      const app = $("app");
      const fit = () => {
        app.style.height = `${Math.round(vv.height)}px`;
        app.style.top = `${Math.round(vv.offsetTop)}px`;
        app.style.bottom = "auto";
        if (state.view === "chat") scrollBottom();
      };
      vv.addEventListener("resize", fit);
      vv.addEventListener("scroll", fit);
      fit();
    }
  }

  function init() {
    bindEvents();

    if (window.speechSynthesis) {
      try {
        window.speechSynthesis.addEventListener("voiceschanged", refreshVoices);
      } catch {}
      refreshVoices();
      setTimeout(refreshVoices, 400);
      setTimeout(refreshVoices, 1500);
    }

    showJoinView();
  }

  init();
})();
