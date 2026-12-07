# Architecture

## Stack

| Layer | Technology |
|-------|-----------|
| Backend | Node.js + TypeScript + Express 4 |
| Database | SQLite via better-sqlite3 (WAL mode) |
| Frontend | React + Vite + TypeScript + Tailwind |
| PWA | vite-plugin-pwa |
| STT | xAI `grok-voice-transcribe-2.0 (xAI; local ASR then gpt-transcribe as fallbacks)` |
| Cleanup | OpenAI `gpt/gemma` — Google `gemma-4-26b-a4b-it` via OpenRouter (B5 benchmark winner; `OPENROUTER_API_KEY`) |
| Test | Vitest + supertest |
| Deployment | systemd behind Caddy |

## System Shape

```text
Browser PWA
  -> /auth/* and /api/*
  -> Express backend
      -> session auth
      -> recording lifecycle
      -> OpenAI STT
      -> OpenAI cleanup
      -> SQLite transcripts + settings + sessions
      -> retention cleanup
  -> built frontend served by the same backend process
```

## Data Flow

```text
Browser Microphone
       │
       ▼
┌─────────────────────────────────────────────┐
│  Frontend (React PWA)                       │
│  1. POST /api/recordings/start              │
│  2. POST /api/recordings/:id/stream (x N)   │
│  3. POST /api/recordings/:id/finish         │
└──────────────────┬──────────────────────────┘
                   │
                   ▼
┌─────────────────────────────────────────────┐
│  Express Backend (port 3100)                │
│                                             │
│  ┌─────────┐  ┌──────────┐  ┌───────────┐ │
│  │ Session │  │ Recording│  │ Transcript│ │
│  │ Auth    │  │ Router   │  │ Router    │ │
│  └─────────┘  └────┬─────┘  └───────────┘ │
│                    │                        │
│                    ▼                        │
│  ┌──────────────────────────────────────┐  │
│  │           Processing Pipeline        │  │
│  │                                      │  │
│  │  Audio chunks                        │  │
│  │     │                                │  │
│  │     ├─ optional speculative start    │  │
│  │     ▼                                │  │
│  │  xAI STT (grok-voice-transcribe-2.0 (xAI; local ASR then gpt-transcribe as fallbacks)) │  │
│  │     │                                │  │
│  │     ├─ stream path (primary)         │  │
│  │     └─ batch path (fallback)         │  │
│  │     │                                │  │
│  │     ▼                                │  │
│  │  LLM Cleanup                         │  │
│  │     └─ OpenRouter (gemma-4-26b-a4b-it) │  │
│  │     │                                │  │
│  │     ▼                                │  │
│  │  SQLite (transcripts table)          │  │
│  └──────────────────────────────────────┘  │
│                                             │
│  ┌──────────────────────────────────────┐  │
│  │  Retention Cleanup (every 1 hour)    │  │
│  │  Deletes transcripts past expiry     │  │
│  └──────────────────────────────────────┘  │
│                                             │
│  ┌──────────────────────────────────────┐  │
│  │  Failed-Audio Store (24 h)           │  │
│  │  Keeps failed dictations' audio in   │  │
│  │  FAILED_AUDIO_DIR (failed-audio.ts)  │  │
│  └──────────────────────────────────────┘  │
└─────────────────────────────────────────────┘
```

## Core Runtime Behaviour

## Recording lifecycle

1. `POST /api/recordings/start` creates an in-memory active recording.
2. `POST /api/recordings/:id/stream` appends raw audio chunks.
3. `POST /api/recordings/:id/finish` finalises the recording, runs STT, runs cleanup, stores the transcript, and returns it.

### Important implication

Active recordings are stored in an in-memory `Map`, not in SQLite. If the backend restarts during a recording, that recording is lost.

The map is bounded (audit finding 5): one chunk, the whole recording's bytes and its duration have configured caps,
and an idle sweeper drops a recording whose owner went quiet for `RECORDING_IDLE_MS` (15 minutes by default). See
[API](./API.md#post-apirecordingsidstream) and [OPERATIONS](./OPERATIONS.md#environment-variables).

## Warmup behaviour

The backend exposes `POST /api/recordings/warmup`.

Purpose:
- pre-establish external API connections
- reduce first-request latency
- make the recording flow feel faster, especially after idle periods

This is a performance optimisation, not a required correctness step.

## Speculative transcription

For recordings that have already accumulated some audio, the backend can begin speculative transcription before `finish` is called.

Why it exists:
- reduces perceived wait time after the user stops recording
- overlaps some STT work with the tail end of recording time

It is best understood as a latency optimisation rather than a separate user-facing feature.

The speculative pass starts 3 s after `/start` with the chunks received so far. `/finish` reuses it **only when no chunk arrived after it**; otherwise it transcribes the whole recording. (Until 2026-12-07 it was also reused when under 30 % of the chunks were new, which silently dropped the end of short dictations — `tests/speculative-tail.test.ts`.)

## Polling and freshness model

The history UI now uses visibility-aware refresh behaviour.

Current model:
- the frontend polls while the tab is visible
- polling pauses when the tab is hidden
- returning to the tab triggers a refresh
- `/api/*` responses are served with `Cache-Control: no-store`
- frontend fetches for history use no-store behaviour to reduce stale results

This is intentionally freshness-first. The app prefers live network reads over cached API data.

## Reverse proxy and session assumptions

The app is intended to run behind Caddy/HTTPS in production.

Important details:
- `trust proxy` is enabled on the Express app
- secure cookies depend on correct proxy forwarding and `NODE_ENV=production`
- remote microphone use requires HTTPS or localhost

If proxy configuration is wrong, authentication may appear broken even when the app itself is working.

## Database Schema

### `transcripts`

| Column | Type | Description |
|--------|------|-------------|
| `id` | TEXT PK | UUID v4 |
| `created_at` | TEXT | ISO timestamp, auto-set |
| `expires_at` | TEXT | ISO timestamp, calculated from retention_days |
| `preview_text` | TEXT | First 200 chars of cleaned text |
| `raw_text` | TEXT | Raw STT output |
| `cleaned_text` | TEXT | LLM-cleaned output |
| `cleanup_model` | TEXT | `google/gemma-4-26b-a4b-it` |
| `stt_model` | TEXT | `grok-voice-transcribe-2.0 (xAI; local ASR then gpt-transcribe as fallbacks)` |
| `used_fallback` | INTEGER | 1 if batch fallback was used |
| `duration_ms` | INTEGER | Recording duration in milliseconds |
| `status` | TEXT | `completed` |

### `user_settings`

Single-row table (`id = 1`):

| Column | Type | Default |
|--------|------|---------|
| `id` | INTEGER PK | 1 |
| `default_cleanup_model` | TEXT | `google/gemma-4-26b-a4b-it` |
| `retention_days` | INTEGER | 14 |

### `sessions`

Used by the express-session store (`src/services/session-store.ts`): sessions survive a service restart, and expired
rows are swept hourly (audit finding 13).

| Column | Type |
|--------|------|
| `sid` | TEXT PK |
| `expired_at` | INTEGER |
| `sess` | TEXT |

## Session Management

- **Library**: express-session with SQLite-backed session persistence (the `sessions` table, same database)
- **Cookie**: httpOnly, secure in production, sameSite=lax
- **TTL**: 7 days
- **Auth model**: single shared password, not multi-user accounts

## Cleanup and retention

- Cleanup uses Google `gemma-4-26b-a4b-it` via OpenRouter (`OPENROUTER_API_KEY`), chosen by the measured Benchmark 5 (`/root/agent-benchmarks/benchmarks/05-cleanup-quality/`). Previously OpenAI `gpt-5-nano` (retired as a served snapshot 2026-12-11); before that Kimi (removed after the Kimi API key was deleted/leaked).
- **Model lifecycle (2026-10-02 pivot; STT changed 2026-10-16).** OpenAI's deprecation wave (the gpt-4o transcription family and whisper-1 go **2027-02-26**; `tts-1`-era TTS **2027-01-06**; the `gpt-5-nano-2025-08-07` snapshot **2026-12-11**) forced deliberate model choices. Cleanup moved to Gemma via OpenRouter on benchmark evidence. STT moved from OpenRouter whisper-large-v3-turbo to **xAI `grok-voice-transcribe-2.0`** after real-voice testing on 2026-10-16: whisper-turbo invented phrases such as "Thank you." and "Bye." on pauses and quiet audio (31 in ~5,700 words of real history against 0 for the OpenAI models), while xAI did not, at ~1.2-2 s per 47 s clip and $0.10 per audio hour. Fallbacks: local ASR (Fluid Speech Mini), then `gpt-transcribe`. Benchmark 6 used clean synthetic audio and could not see this failure.
- Retention cleanup runs on an interval and deletes transcripts past expiry.
- Retention affects stored transcript history, not active in-memory recordings.

## PWA note

The frontend is installable and precaches static assets, but the app should be thought of as an **installable networked PWA**, not as an offline dictation app.
