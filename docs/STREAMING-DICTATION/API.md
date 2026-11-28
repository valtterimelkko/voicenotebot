# API Reference

Base URL: `http://localhost:3100`

All `/api/*` endpoints require authentication (session cookie). Unauthenticated requests return `401 { "error": "Authentication required" }`.

---

## Authentication

### POST /auth/login

Authenticate with password. Sets session cookie.

**Request:**

```json
{
  "password": "your-password"
}
```

**Response (200):**

```json
{
  "ok": true
}
```

**Errors:**

| Status | Body | Condition |
|--------|------|-----------|
| 400 | `{ "error": "Password is required" }` | Missing or non-string password |
| 401 | `{ "error": "Invalid credentials" }` | Wrong password or no `PASSWORD_HASH` configured |
| 429 | `{ "error": "Too many login attempts. Try again later." }` | More than `LOGIN_MAX_ATTEMPTS` failures from one address, or `LOGIN_GLOBAL_MAX_ATTEMPTS` overall, within `LOGIN_WINDOW_MS`. Carries `Retry-After`; a correct password is refused too while blocked |

---

### POST /auth/logout

Destroy current session.

**Response (200):**

```json
{
  "ok": true
}
```

---

### GET /auth/session

Check if current session is authenticated.

**Response (200):**

```json
{
  "authenticated": true
}
```

```json
{
  "authenticated": false
}
```

---

## Recordings

### POST /api/recordings/start

Begin a new recording session. Returns a UUID for subsequent stream/finish calls.

**Request:** No body required.

**Response (200):**

```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000"
}
```

---

### POST /api/recordings/:id/stream

Send an audio chunk for the recording. Chunks are buffered in memory until finish.

**Request:**
- Content-Type: `application/octet-stream`
- Body: Raw binary audio data (WebM format)

A recording is bounded, and an abandoned one is dropped (audit finding 5). The limits are configuration, not
arbitrary numbers (`HOST`-style environment overrides are in [OPERATIONS](./OPERATIONS.md#environment-variables)):

| Limit | Default | Behaviour when exceeded |
|-------|---------|--------------------------|
| One chunk | 1 MB (`MAX_CHUNK_BYTES`) | `413`, recording keeps working |
| Whole recording | 64 MB (`MAX_RECORDING_BYTES`) | `413`, recording keeps working |
| Duration | 2 h (`MAX_RECORDING_MS`) | `413`, recording keeps working |
| Idle | 15 min without a chunk (`RECORDING_IDLE_MS`) | swept from memory; later calls answer `404` |

**Response (200):**

```json
{
  "ok": true
}
```

**Errors:**

| Status | Body | Condition |
|--------|------|-----------|
| 400 | `{ "error": "Empty or invalid audio chunk" }` | Non-buffer or empty body |
| 401 | `{ "error": "Authentication required" }` | No session and no valid service token — answered before the body is read |
| 404 | `{ "error": "Recording session not found" }` | Unknown, already-finished, swept or already-aborted recording ID |
| 413 | `{ "error": "Audio chunk is too large" }` | One chunk over `MAX_CHUNK_BYTES` |
| 413 | `{ "error": "Recording is too large" }` | The recording would pass `MAX_RECORDING_BYTES` |
| 413 | `{ "error": "Recording is too long" }` | The recording has run past `MAX_RECORDING_MS` |

---

### POST /api/recordings/:id/finish

Finalize recording: transcribe audio, run cleanup, store transcript.

**Request:** No body required.

**Response (200):** Full transcript object:

```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "created_at": "2026-04-23 14:30:00",
  "expires_at": "2026-05-07 14:30:00",
  "preview_text": "First 200 characters of cleaned text...",
  "raw_text": "Raw STT output...",
  "cleaned_text": "Cleaned up transcript...",
  "cleanup_model": "google/gemma-4-26b-a4b-it",
  "stt_model": "grok-voice-transcribe-2.0 (xAI; local ASR then gpt-transcribe as fallbacks)",
  "used_fallback": 0,
  "duration_ms": 15420,
  "status": "completed"
}
```

If STT fails, `raw_text` and `cleaned_text` will be empty strings. If cleanup fails, `cleaned_text` falls back to `raw_text`.

**Errors:**

| Status | Body | Condition |
|--------|------|-----------|
| 404 | `{ "error": "Recording session not found" }` | Unknown or already-finished recording ID |

---

## Transcripts

### GET /api/transcripts

List all transcripts, newest first.

**Response (200):**

```json
{
  "transcripts": [
    {
      "id": "...",
      "created_at": "...",
      "expires_at": "...",
      "preview_text": "...",
      "raw_text": "...",
      "cleaned_text": "...",
      "cleanup_model": "google/gemma-4-26b-a4b-it",
      "stt_model": "grok-voice-transcribe-2.0 (xAI; local ASR then gpt-transcribe as fallbacks)",
      "used_fallback": 0,
      "duration_ms": 15420,
      "status": "completed"
    }
  ]
}
```

---

### GET /api/transcripts/search?q=...

Search transcripts by text content. Searches both `cleaned_text` and `raw_text` fields using LIKE.

**Query Parameters:**

| Param | Required | Description |
|-------|----------|-------------|
| `q` | No | Search term (case-insensitive substring match) |

**Response (200):**

```json
{
  "transcripts": [ ... ]
}
```

If `q` is empty or missing, returns `{ "transcripts": [] }`.

---

### GET /api/transcripts/:id

Get a single transcript by ID.

**Response (200):** Transcript object (same shape as individual items above).

**Errors:**

| Status | Body | Condition |
|--------|------|-----------|
| 404 | `{ "error": "Transcript not found" }` | No transcript with that ID |

---

### DELETE /api/transcripts/:id

Delete a transcript.

**Response (200):**

```json
{
  "ok": true
}
```

**Errors:**

| Status | Body | Condition |
|--------|------|-----------|
| 404 | `{ "error": "Transcript not found" }` | No transcript with that ID |

---

## Settings

### GET /api/settings

Get current user settings.

**Response (200):**

```json
{
  "default_cleanup_model": "google/gemma-4-26b-a4b-it",
  "retention_days": 14,
  "stt_vocabulary": "Claude, Parakeet, ...",
  "stt_language": "en"
}
```

`stt_language` pins the transcription language: an ISO-639-1 code (e.g. `en`,
`fi`) or `auto` for per-clip language detection.

---

### PUT /api/settings

Update user settings. Supports partial updates.

**Request:**

```json
{
  "default_cleanup_model": "google/gemma-4-26b-a4b-it",
  "retention_days": 30,
  "stt_language": "fi"
}
```

All fields are optional. `default_cleanup_model` must be `"google/gemma-4-26b-a4b-it"` (the only supported cleanup model). `retention_days` must be a number. `stt_language` must be `"auto"` or a two-letter ISO-639-1 code; invalid values are ignored.

---

## Health

### GET /health

Unauthenticated health check. Probes the SQLite connection with `SELECT 1`, so
it reflects whether the backend can actually serve requests — not just whether
the process is listening.

**Response (200):**

```json
{
  "status": "ok",
  "timestamp": "2026-04-23T14:30:00.000Z"
}
```

**Response (503)** — the database connection is unavailable:

```json
{
  "status": "degraded",
  "error": "The database connection is not open"
}
```

---

## Data Model

### Transcript

| Field | Type | Description |
|-------|------|-------------|
| `id` | string (UUID) | Primary key |
| `created_at` | string | SQLite datetime, auto-generated |
| `expires_at` | string | ISO timestamp, `created_at + retention_days` (settings API / env `RETENTION_DAYS`) → retention job hourly `DELETE where expires_at < now()` — see [`OPERATIONS.md`](./OPERATIONS.md) § Retention Behaviour |
| `preview_text` | string | First 200 characters of `cleaned_text` |
| `raw_text` | string | Direct STT output |
| `cleaned_text` | string | LLM-processed output |
| `cleanup_model` | string | `"google/gemma-4-26b-a4b-it"` |
| `stt_model` | string | `"grok-voice-transcribe-2.0 (xAI; local ASR then gpt-transcribe as fallbacks)"` |
| `used_fallback` | number | `1` if batch STT fallback was used, `0` otherwise |
| `duration_ms` | number \| null | Recording duration in milliseconds |
| `status` | string | Always `"completed"` |

---

## Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `PORT` | No | `3100` | Server port |
| `NODE_ENV` | No | `development` | Set to `production` for secure cookies |
| `SESSION_SECRET` | Yes | `dev-secret-change-in-prod` | Secret for session cookie signing |
| `PASSWORD_HASH` | Yes | (empty) | bcrypt hash of the login password |
| `OPENAI_API_KEY` | Yes | (empty) | OpenAI API key for STT and cleanup |
| `DEFAULT_CLEANUP_MODEL` | No | `google/gemma-4-26b-a4b-it` | Informational — the cleanup service pins its model in code |
| `XAI_API_KEY` | **Yes** | — | Required for primary STT (xAI Grok) |
| `OPENROUTER_API_KEY` | **Yes** | — | Required for cleanup (OpenRouter route) |
| `RETENTION_DAYS` | No | `14` | Days before transcripts are auto-deleted |
| `DATABASE_PATH` | No | `data/transcripts.db` | SQLite database file path |

---

## Cleanup Contract

Transcript cleanup calls the OpenRouter chat completions endpoint
(`https://openrouter.ai/api/v1/chat/completions`) directly, using
`OPENROUTER_API_KEY` (STT uses `XAI_API_KEY`, with `OPENAI_API_KEY` for the last-resort tier).

- **Model**: `google/gemma-4-26b-a4b-it` (non-reasoning; thinking off)
- **Temperature**: 0.3 (matches Benchmark 5 conditions)
- **Retry**: once on transient 429/5xx; then the route logs `cleanup_failed`
  and keeps the raw transcript
- **No words heard**: when the transcript has fewer than two letters (a silent or
  broken recording), cleanup is skipped, the route logs `stt_no_words` and the
  transcript is saved with empty text and `status: "error"`, so the model never
  answers a near-empty input as if it were a chat message
- **Response**: `choices[0].message.content`, post-processed by the British
  -ise spelling pass

The cleanup model, its provider and the STT model are exposed by
`GET /api/settings` as `effective_cleanup_model`, `cleanup_provider` and
`stt_model`, sourced from `src/services/models.ts` — the single source of
truth for what actually runs.

> Kimi cleanup (`api.kimi.com`) was removed after the Kimi API key was
> deleted/leaked and the Kimi subscription expired. `KIMI_API_KEY` is no
> longer read anywhere in this app.
