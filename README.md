# Fast n Furious · One Last Ride

A tiny two-person, hands-free comms app for a ride down NH544.

- **John** (on the Dio): in Ride Mode the **mic stays live** the whole time. Whatever he says is auto-segmented by voice activity and sent as a voice clip **and** a Whisper transcript once he pauses (~1.3s). Sandhra's texts are read aloud into his AirPods; the mic is gated while she is being read out. Pause/Resume mic button + Mic sensitivity setting included.
- **Sandhra** (in the Baleno): normal text chat. John's replies arrive as a transcript plus the original voice recording.
- **Rooms**: pick a name (John / Sandhra) + a room code on both phones. No accounts, no installs.

## Live

- App (GitHub Pages): https://johnmerston.github.io/Fast-n-Furious/
- Relay (Cloudflare Worker): https://fast-n-furious-relay.johnmerston95.workers.dev

## How it works

```
iPhone Safari ──WebSocket──▶ Cloudflare Worker (fast-n-furious-relay)
                                 │
                                 ▼
                     Durable Object per room code (SQLite)
                     ├─ text messages (Sandhra)
                     ├─ voice notes (John, VAD-segmented WAV clips)
                     ├─ Whisper transcript (@cf/openai/whisper-large-v3-turbo)
                     └─ presence + history
```

### Ride Mode flow (John's phone)

1. Tap **Start Ride Mode** once → requests mic permission, unlocks Safari audio, holds the screen wake lock, and opens a **continuous mic** until End. Keep the screen on, plugged in, Safari in the foreground.
2. The first ~0.8s learns the noise floor (fan/wind/helmet), then the mic VAD arms. The overlay shows a live level meter + **MIC LIVE**.
3. John speaks → **Hearing you…** → when he pauses for ~1.3s (or hits 15s max), the clip uploads. A tentative capture needs 240ms of sustained sound and 650ms minimum to become a note.
4. Her text arrives → chime → read aloud in the AirPods. While TTS plays (plus ~0.4s cooldown) the VAD is gated so her voice isn't captured; if John is mid-sentence, TTS waits for him to finish.
5. **Pause mic** discards any in-progress capture and stops broadcasting until resumed. **Mic sensitivity** (Settings) switches the noise-margin between Low / Normal / High.
6. Messages that arrive while reading/recording are queued and handled next.

### Frontend files

- `index.html`, `styles.css`, `app.js`, `config.js` — static app hosted on GitHub Pages.
- `worker/` — Cloudflare Worker + Durable Object source (`wrangler deploy` from this folder).

## Deploying

Frontend: push to `main`; GitHub Pages serves the repo root.

Worker:

```bash
cd worker
npx wrangler deploy
```

Bindings (in `worker/wrangler.jsonc`):

- `ROOMS` — Durable Object class `Room`, SQLite-backed (free plan compatible).
- `AI` — Workers AI (Whisper `@cf/openai/whisper-large-v3-turbo`).

## Notes / limits

- Free tiers cover this easily: Workers free plan + Workers AI 10,000 neurons/day (Whisper ≈ 47 neurons per audio minute).
- Google Sheets mirror was intentionally dropped; the Durable Object keeps the full room transcript + audio clips.
- GitHub Pages on a free account requires a **public** repo; making the repo private will take the site offline unless on Pro. No secrets live in this repo.
- Use a random room code; anyone with the code can join the room.
