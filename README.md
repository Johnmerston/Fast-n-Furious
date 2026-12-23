# Fast n Furious · One Last Ride

A tiny two-person, hands-free comms app for a ride down NH544.

- **John** (on the Dio): his phone reads Sandhra's texts aloud into his AirPods, then opens the mic for **10 seconds** so he can reply without touching the phone. His reply is sent as a voice clip **and** a Whisper transcript.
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
                     ├─ voice notes (John, 10s WAV clips)
                     ├─ Whisper transcript (@cf/openai/whisper-large-v3-turbo)
                     └─ presence + history
```

### Ride Mode flow (John's phone)

1. Tap **Start Ride Mode** once → requests mic permission, unlocks Safari audio, holds the screen wake lock. Keep the screen on, plugged in, Safari in the foreground.
2. Sandhra's text arrives → chime → read aloud in the AirPods.
3. Chime → **SPEAK NOW** countdown 10 → 9 → … → 0 → mic closes, clip uploads.
4. If the 10 seconds are silent, nothing is sent. Noise suppression/AirPods mic is used for the recording.
5. His clip lands on Sandhra's phone; the transcript appears in the same bubble a second or two later.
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
