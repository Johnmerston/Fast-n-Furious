// Fast n Furious — relay Worker
// One Durable Object per room code. WebSocket fan-out + SQLite message log + audio clips + Whisper transcripts.

const ROOM_RE = /^[A-Z0-9]{4,12}$/;
const MAX_TEXT = 500;
const MAX_AUDIO_B64 = 1_400_000;
const WHISPER_MODEL = "@cf/openai/whisper-large-v3-turbo";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Range",
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS,
    },
  });

const normalizeRoom = (s) => String(s || "").trim().toUpperCase();
const cleanName = (s) => String(s || "").trim().slice(0, 24) || "Guest";
const cleanDevice = (s) => (/^[A-Za-z0-9_-]{8,64}$/.test(String(s || "")) ? String(s) : "");
const cleanClientId = (s) =>
  /^[A-Za-z0-9_-]{6,80}$/.test(String(s || "")) ? String(s) : crypto.randomUUID();

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    if (url.pathname === "/health") {
      return json({ ok: true, service: "fast-n-furious-relay" });
    }

    if (url.pathname === "/ws") {
      const room = normalizeRoom(url.searchParams.get("room"));
      const device = cleanDevice(url.searchParams.get("device"));
      const name = cleanName(url.searchParams.get("name"));
      if (!ROOM_RE.test(room)) return new Response("Bad room code", { status: 400 });
      if (!device) return new Response("Bad device", { status: 400 });
      if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
        return json({ error: "Expected WebSocket upgrade" }, 426);
      }
      const target = new URL(request.url);
      target.searchParams.set("room", room);
      target.searchParams.set("device", device);
      target.searchParams.set("name", name);
      return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(new Request(target.toString(), request));
    }

    const audioMatch = url.pathname.match(/^\/audio\/([A-Za-z0-9]{4,12})\/(\d+)$/);
    if (audioMatch) {
      const room = audioMatch[1].toUpperCase();
      return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(request);
    }

    return new Response("Fast n Furious relay. Endpoints: /ws and /audio/ROOM/ID", {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  },
};

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        sender_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        text TEXT,
        transcript TEXT,
        status TEXT,
        mime TEXT,
        duration_ms INTEGER,
        audio_b64 TEXT,
        client_id TEXT NOT NULL,
        UNIQUE(sender_id, client_id)
      );
    `);
  }

  /* ------------------------------- HTTP ------------------------------- */

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/ws") {
      if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
        return new Response("Expected WebSocket", { status: 426 });
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({
        deviceId: url.searchParams.get("device") || "",
        name: url.searchParams.get("name") || "Guest",
      });

      const after = Math.max(0, Number(url.searchParams.get("after")) || 0);
      try {
        const rows = this.listAfter(after);
        server.send(JSON.stringify({ type: "history", messages: rows.map(rowToMessage) }));
      } catch (err) {
        // ignore; presence still goes out
      }
      this.broadcastPresence();
      return new Response(null, { status: 101, webSocket: client });
    }

    const audioMatch = url.pathname.match(/^\/audio\/([A-Za-z0-9]{4,12})\/(\d+)$/);
    if (audioMatch) {
      return this.serveAudio(request, Number(audioMatch[2]));
    }

    return new Response("Not found", { status: 404 });
  }

  /* --------------------------- WebSocket events --------------------------- */

  async webSocketMessage(ws, raw) {
    let msg;
    try {
      const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    const who = ws.deserializeAttachment?.() || {};
    const senderId = cleanDevice(who.deviceId);
    const senderName = cleanName(who.name);
    if (!senderId) return;

    if (msg.type === "ping") {
      this.sendTo(ws, { type: "pong", t: Date.now() });
      return;
    }

    if (msg.type === "text") {
      const text = String(msg.text ?? "").trim().slice(0, MAX_TEXT);
      if (!text) return;
      const clientId = cleanClientId(msg.clientId);
      const existing = this.findByClientId(senderId, clientId);
      if (existing) {
        this.sendTo(ws, { type: "message", message: rowToMessage(existing) });
        return;
      }
      try {
        const ts = Date.now();
        this.ctx.storage.sql.exec(
          "INSERT INTO messages (ts, sender_id, sender_name, kind, text, client_id) VALUES (?, ?, ?, 'text', ?, ?)",
          ts, senderId, senderName, text, clientId
        );
        const id = this.ctx.storage.sql.exec("SELECT last_insert_rowid() AS id").one().id;
        const message = {
          id, ts, senderId, senderName, kind: "text", text,
          transcript: null, status: null, mime: null, durationMs: null,
          clientId, hasAudio: false,
        };
        this.broadcast({ type: "message", message });
      } catch (err) {
        this.sendTo(ws, { type: "error", clientId, error: "Could not store message" });
      }
      return;
    }

    if (msg.type === "voice") {
      const clientId = cleanClientId(msg.clientId);
      const existing = this.findByClientId(senderId, clientId);
      if (existing) {
        this.sendTo(ws, { type: "message", message: rowToMessage(existing) });
        return;
      }
      const audio = typeof msg.audio === "string" ? msg.audio : "";
      if (!audio || audio.length > MAX_AUDIO_B64) {
        this.sendTo(ws, { type: "error", clientId, error: "Audio too large or missing" });
        return;
      }
      let bytes;
      try {
        bytes = b64ToBytes(audio);
      } catch {
        this.sendTo(ws, { type: "error", clientId, error: "Bad audio encoding" });
        return;
      }
      if (bytes.length < 800) {
        this.sendTo(ws, { type: "error", clientId, error: "Audio too short" });
        return;
      }
      const mime = ["audio/wav", "audio/x-wav", "audio/mp4", "audio/webm", "audio/mpeg", "audio/ogg"].includes(msg.mime)
        ? msg.mime
        : "audio/wav";
      const durationMs = Math.max(500, Math.min(20000, Math.round(Number(msg.durationMs) || 0)));

      try {
        const ts = Date.now();
        this.ctx.storage.sql.exec(
          "INSERT INTO messages (ts, sender_id, sender_name, kind, status, mime, duration_ms, audio_b64, client_id) VALUES (?, ?, ?, 'voice', 'pending', ?, ?, ?, ?)",
          ts, senderId, senderName, mime, durationMs, audio, clientId
        );
        const id = this.ctx.storage.sql.exec("SELECT last_insert_rowid() AS id").one().id;
        const message = {
          id, ts, senderId, senderName, kind: "voice", text: null,
          transcript: null, status: "pending", mime, durationMs,
          clientId, hasAudio: true,
        };
        this.broadcast({ type: "message", message });

        // Transcribe asynchronously; chat/clip playback does not wait for this.
        this.ctx.waitUntil(this.transcribe(id, audio));
      } catch (err) {
        this.sendTo(ws, { type: "error", clientId, error: "Could not store voice note" });
      }
    }
  }

  async webSocketClose(ws, code, reason) {
    try { ws.close(code, reason); } catch {}
    this.broadcastPresence();
  }

  async webSocketError(ws) {
    try { ws.close(1011, "error"); } catch {}
    this.broadcastPresence();
  }

  /* ----------------------------- Transcription ----------------------------- */

  async transcribe(id, audioB64) {
    let transcript = null;
    let status = "failed";
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const out = await this.env.AI.run(WHISPER_MODEL, {
          audio: audioB64,
          task: "transcribe",
          language: "en",
          vad_filter: true,
          condition_on_previous_text: false,
          initial_prompt:
            "A conversation between John, who is riding a scooter, and Sandhra, who is in a car in Coimbatore, Tamil Nadu. Sandhra may use Malayalam words such as chetta, chechi, mole, and local place names like Kaniyur, Neelambur and Palakkad.",
        });
        const text = String((out && (out.text ?? out.result?.text)) || "").trim();
        transcript = text;
        status = "done";
        break;
      } catch (err) {
        if (attempt === 0) await new Promise((r) => setTimeout(r, 500));
      }
    }
    try {
      this.ctx.storage.sql.exec(
        "UPDATE messages SET transcript = ?, status = ? WHERE id = ?",
        transcript, status, id
      );
      this.broadcast({ type: "update", id, transcript, status });
    } catch {}
  }

  /* -------------------------------- Audio -------------------------------- */

  serveAudio(request, id) {
    const row = this.ctx.storage.sql
      .exec("SELECT mime, audio_b64 FROM messages WHERE id = ? AND kind = 'voice'", id)
      .toArray()[0];
    if (!row || !row.audio_b64) return new Response("Not found", { status: 404 });

    let bytes;
    try { bytes = b64ToBytes(row.audio_b64); }
    catch { return new Response("Corrupt audio", { status: 500 }); }

    const total = bytes.length;
    const mime = row.mime || "audio/wav";
    const headers = {
      "Content-Type": mime,
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, max-age=86400",
      ...CORS,
    };

    const range = request.headers.get("Range");
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (m) {
        let start, end;
        if (m[1] === "" && m[2] !== "") {
          start = Math.max(0, total - Number(m[2]));
          end = total - 1;
        } else {
          start = m[1] === "" ? 0 : Number(m[1]);
          end = m[2] === "" ? total - 1 : Number(m[2]);
        }
        if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
          return new Response(null, {
            status: 416,
            headers: { ...headers, "Content-Range": `bytes */${total}` },
          });
        }
        end = Math.min(end, total - 1);
        const slice = bytes.slice(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            ...headers,
            "Content-Range": `bytes ${start}-${end}/${total}`,
            "Content-Length": String(slice.length),
          },
        });
      }
    }

    return new Response(bytes, {
      status: 200,
      headers: { ...headers, "Content-Length": String(total) },
    });
  }

  /* ------------------------------- Helpers ------------------------------- */

  listAfter(after) {
    return this.ctx.storage.sql
      .exec(
        `SELECT id, ts, sender_id, sender_name, kind, text, transcript, status, mime, duration_ms, client_id,
                (audio_b64 IS NOT NULL) AS has_audio
           FROM messages
          WHERE id > ?
          ORDER BY id ASC
          LIMIT 3000`,
        after
      )
      .toArray();
  }

  findByClientId(senderId, clientId) {
    return this.ctx.storage.sql
      .exec(
        `SELECT id, ts, sender_id, sender_name, kind, text, transcript, status, mime, duration_ms, client_id,
                (audio_b64 IS NOT NULL) AS has_audio
           FROM messages
          WHERE sender_id = ? AND client_id = ?
          LIMIT 1`,
        senderId, clientId
      )
      .toArray()[0];
  }

  sendTo(ws, payload) {
    try { ws.send(JSON.stringify(payload)); } catch {}
  }

  broadcast(payload) {
    const data = JSON.stringify(payload);
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(data); } catch {}
    }
  }

  broadcastPresence() {
    const devices = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== 1) continue;
      const att = ws.deserializeAttachment?.() || {};
      if (att.deviceId) devices.push({ deviceId: att.deviceId, name: cleanName(att.name) });
    }
    this.broadcast({ type: "presence", devices });
  }
}

/* ------------------------------ Utilities ------------------------------ */

function rowToMessage(r) {
  return {
    id: Number(r.id),
    ts: Number(r.ts),
    senderId: String(r.sender_id),
    senderName: String(r.sender_name),
    kind: String(r.kind),
    text: r.text ?? null,
    transcript: r.transcript ?? null,
    status: r.status ?? null,
    mime: r.mime ?? null,
    durationMs: r.duration_ms == null ? null : Number(r.duration_ms),
    clientId: String(r.client_id || ""),
    hasAudio: Boolean(Number(r.has_audio)),
  };
}

function b64ToBytes(b64) {
  const clean = String(b64).replace(/\s+/g, "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
