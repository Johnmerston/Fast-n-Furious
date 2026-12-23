# Fast n Furious · One Last Ride

A tiny two-person, hands-free comms app for a ride down NH544.

- **John** (riding in the Omni): in Ride Mode, her texts are read aloud into his AirPods and he **taps a giant button** to record a voice note and taps again to send. A 20s auto-stop, chimes, and a spoken "Sent." keep his eyes on the road. Sandhra gets the original clip **and** a Whisper transcript. Tapping while she is being read aloud cuts the TTS off and records immediately (barge-in).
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
                     ├─ voice notes (John, tap-to-talk WAV clips, up to 20s)
                     ├─ Whisper transcript (@cf/openai/whisper-large-v3-turbo)
                     └─ presence + history
```

### Ride Mode flow (John's phone)

1. Tap **Start Ride Mode** once → unlocks Safari audio, holds the screen wake lock, asks for mic permission once, and primes TTS: *"Ride mode ready. Tap the big button to record."* Keep the screen on, plugged in, Safari in the foreground.
2. **Idle:** huge **Tap to talk** button (the whole centre of the overlay). The mic is closed while idle.
3. **Tap once:** rising chime, 160ms later recording starts → red overlay, **Recording…**, remaining-seconds countdown (20 → 1) on the ring.
4. **Tap again:** falling chime, stop, WAV, upload → Sandhra gets the voice note; transcript follows from Whisper. A spoken **"Sent."** confirms it.
5. **Auto-stop at 20s** if he doesn't tap. Silence/quiet clips are discarded.
6. Her text arrives → chime → read aloud in the AirPods. **Tapping while she's being read** cuts the TTS off and starts recording (barge-in). Texts that arrive while he's recording are read after he sends.
7. **Settings** now has just Read-aloud + voice picker; the old continuous-mic controls were removed.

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
