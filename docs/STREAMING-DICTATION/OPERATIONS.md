# Operations

## Deployment Model

Streaming Dictation runs as a **systemd-managed Node.js service** and is expected to sit behind **Caddy/HTTPS** in production.

The backend serves both:
- the REST API
- the built frontend static assets

That means one service on port `3100` is the operational centre of the app.

The backend runs as a **dedicated unprivileged service user** and binds **one named interface**, not every
interface (audit finding 10). See [Service user](#service-user-staged--the-committed-unit-still-runs-as-root) and
[Listener addresses](#listener-addresses).

## Prerequisites

- Node.js 20+
- npm
- systemd
- Caddy or equivalent reverse proxy for HTTPS in production

## First-Time Setup

### 1) Backend

```bash
cd /root/voicenotebot/streaming-dictation/backend
npm ci

# Secrets live outside the repository tree, owner-only, so no git operation can publish them.
install -d -m 0700 /root/.config/voicenotebot
install -m 0600 .env.example /root/.config/voicenotebot/streaming-dictation.env
```

The service reads `/root/.config/voicenotebot/streaming-dictation.env` (`EnvironmentFile=` in the unit); the
repository keeps only `.env.example`. Generate a password hash:

```bash
node -e "const bcrypt = require('bcrypt'); bcrypt.hash('your-password', 10).then(h => console.log(h))"
```

Put the output into `/root/.config/voicenotebot/streaming-dictation.env` as `PASSWORD_HASH=...`.

Then build the backend:

```bash
npm run build
```

### 2) Frontend

```bash
cd /root/voicenotebot/streaming-dictation/frontend
npm ci
npm run build
```

### 3) Install the service file

```bash
cp /root/voicenotebot/streaming-dictation/systemd/streaming-dictation.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable streaming-dictation
systemctl start streaming-dictation
```

### Service user (staged — the committed unit still runs as root)

The committed unit runs as `root` **on purpose** (parent ruling, 2026-11-28): `/root` is mode `0700` and no service
account exists on this host, so a non-root user cannot reach `/root/voicenotebot` without host changes the owner has to
approve. It already carries the hardening that needs no host rework (see below).

The switch to a dedicated account is staged in [`streaming-dictation/systemd/nonroot.conf.example`](../../streaming-dictation/systemd/nonroot.conf.example),
which lists every step and the checks to run before installing it. Summary — do all of it, or the service will not
start:

```bash
useradd --system --no-create-home --shell /usr/sbin/nologin voicenotebot
chown -R voicenotebot:voicenotebot /root/voicenotebot/streaming-dictation/backend/data
chown voicenotebot:voicenotebot /root/.config/voicenotebot/streaming-dictation.env
chmod 0600 /root/.config/voicenotebot/streaming-dictation.env
# The app reads its own service token at boot (SERVICE_TOKEN_FILE), so the account needs it too.
chown voicenotebot:voicenotebot /root/.config/streaming-dictation/service-token
chmod 0600 /root/.config/streaming-dictation/service-token
# /root is 0700: grant traverse-only access, never read.
setfacl -m u:voicenotebot:--x /root /root/voicenotebot /root/.config \
                             /root/.config/voicenotebot /root/.config/streaming-dictation
```

Then install the drop-in as `/etc/systemd/system/streaming-dictation.service.d/nonroot.conf`, `systemctl daemon-reload`
and restart, and check **both** addresses (below) plus one dictation from the Wheelhouse large view.

Why it matters: the app runs `ffmpeg` over user-supplied media, so a codec/parser exploit or an application compromise
must not land as root (audit finding 10).

Hardening that already applies under `root`: `NoNewPrivileges=yes`, `ProtectSystem=strict` with `ReadWritePaths=`
limited to `backend/data` (the only path the backend writes: SQLite database/WAL/SHM and kept failed audio),
`PrivateTmp=yes` (ffmpeg's temporary files live in a private directory), `PrivateDevices=yes`, `ProtectKernelTunables`,
`ProtectKernelModules`, `ProtectControlGroups`, `RestrictSUIDSGID`, `LockPersonality`, `RestrictAddressFamilies=AF_INET
AF_INET6 AF_UNIX` and `UMask=0077`. These were run as a disposable transient unit with the same properties before
committing them.

A token file that cannot be read is no longer silent: the backend logs a warning naming `SERVICE_TOKEN_FILE` (the token
itself is never logged), instead of quietly serving with no service token at all.

### Listener addresses

The listener binds a **list of named interfaces**, one listener each, never every interface (audit finding 10: the
live service answered on the host's public address). There are two consumers, and both must keep working (reviewer
finding 1):

| Consumer | Address it uses | Why |
|----------|-----------------|-----|
| Caddy (reverse proxy) | `172.18.0.1:3100` | Caddy runs in a Docker container and proxies to `host.docker.internal:3100`, which resolves to the docker bridge on the host |
| Wheelhouse command centre | `127.0.0.1:3100` | `CC_DICTATION_URL` in its own unit; its large-view dictation mic posts through the service token |

So `HOST` is a comma-separated list and **loopback is always included**. The default (`127.0.0.1,172.18.0.1`) already
serves both, which is why the live environment file needs no change:

```bash
# Optional override in /root/.config/voicenotebot/streaming-dictation.env. Never 0.0.0.0.
HOST=127.0.0.1,172.18.0.1
```

A wildcard (`0.0.0.0`, `::`) is refused and replaced by that default, so a copy-pasted wildcard cannot expose the
backend. Confirm the bridge address before relying on it (`ip -4 addr show | grep br-`; `getent hosts
host.docker.internal` inside the Caddy container).

The unit is ordered `After=docker.service` / `Wants=docker.service` so a reboot brings the bridge up first, and a bind
that still fails is retried inside the process rather than exiting — so a missing interface cannot trip the unit's
start limit. Verify both after any restart:

```bash
curl -s http://127.0.0.1:3100/health && curl -s http://172.18.0.1:3100/health   # both, not one
ss -ltnp | grep 3100   # two listeners, no 0.0.0.0 and not the public address
```

If Caddy ever moves onto the host (or into host networking), set `HOST=127.0.0.1` alone and keep the port firewalled:

```bash
iptables -I INPUT -p tcp --dport 3100 ! -s 127.0.0.1 -j DROP
```

## Routine Deployment

Use the deploy script for normal updates:

```bash
bash /root/voicenotebot/streaming-dictation/scripts/deploy.sh
```

What it does:
1. checks that the environment file `/root/.config/voicenotebot/streaming-dictation.env` exists
2. installs backend dependencies with `npm ci` (the lockfile is enforced, audit finding 12)
3. builds backend TypeScript
4. installs frontend dependencies with `npm ci`
5. builds the frontend bundle
6. restarts the `streaming-dictation` systemd service
7. shows recent service status/logs

## Service Management

```bash
systemctl start streaming-dictation
systemctl stop streaming-dictation
systemctl restart streaming-dictation
systemctl status streaming-dictation
systemctl enable streaming-dictation
systemctl disable streaming-dictation
```

## Logs

```bash
journalctl -u streaming-dictation -f
journalctl -u streaming-dictation -n 100 --no-pager
journalctl -u streaming-dictation --since today
journalctl -u streaming-dictation | grep -i error
```

## Health Checks

```bash
curl http://localhost:3100/health
```

`/health` runs `SELECT 1` against the database, so it reports the backend's
real ability to serve requests. Healthy → `200 {"status":"ok",...}`; if the DB
connection is unavailable → `503 {"status":"degraded","error":"..."}`. Point any
uptime monitor here.

## Service Restart Policy

The systemd unit uses `Restart=always` (with a crash-loop guard): a stray
signal, OOM, or crash revives the service within `RestartSec`. The process
handles `SIGTERM`/`SIGINT` by closing the database and exiting cleanly so
systemd can restart it — it must not keep serving over a closed DB.

## Reverse Proxy Notes

Production behaviour depends on correct reverse-proxy setup.

Important points:
- Express is configured with `trust proxy`
- secure session cookies depend on HTTPS and correct proxy forwarding
- microphone access from remote devices requires HTTPS
- if login appears broken only in production, check the proxy before assuming the app code is wrong
- the backend is not exposed on every interface: it binds the addresses named by `HOST` (loopback plus the docker
  bridge by default), one listener each, and the public entry point is Caddy ([Listener addresses](#listener-addresses))

## Session Store

Sessions are stored in the `sessions` table of the same SQLite database and survive a service restart; expired rows
are swept hourly. See [AUTH](./AUTH.md).

## Environment Variables

All variables are read from `/root/.config/voicenotebot/streaming-dictation.env` (owner-only, outside the
repository tree, so a stray `git add` cannot publish the secrets). Copy `streaming-dictation/backend/.env.example`
there and fill it in; the repository keeps only the example.

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `PORT` | No | `3100` | Server listen port |
| `HOST` | No | `127.0.0.1,172.18.0.1` | Comma-separated interfaces to bind, one listener each; loopback is always included and a wildcard is refused. The default already serves both the containerised Caddy (bridge) and the Wheelhouse (loopback); see [Listener addresses](#listener-addresses) |
| `NODE_ENV` | No | `development` | Set to `production` for secure cookies |
| `SESSION_SECRET` | **Yes in production** | development placeholder | Session signing secret. Production **refuses to start** unless it is set, at least 32 characters and not the placeholder; a missing secret would let anyone forge a session cookie |
| `PASSWORD_HASH` | Yes | (empty) | bcrypt hash for login |
| `OPENAI_API_KEY` | Yes | (empty) | OpenAI API key (STT and cleanup) |
| `DEFAULT_CLEANUP_MODEL` | No | `google/gemma-4-26b-a4b-it` | informational; the cleanup service pins its model in code and `/api/settings` reports the truth |
| `XAI_API_KEY` | **Yes (for STT)** | — | xAI key; primary transcription via `https://api.x.ai/v1/stt` (falls back to local ASR, then OpenAI) |
| `OPENROUTER_API_KEY` | **Yes (for cleanup)** | — | OpenRouter key; cleanup runs on `google/gemma-4-26b-a4b-it` |
| `RETENTION_DAYS` | No | `14` | Auto-delete transcripts after N days |
| `JSON_BODY_LIMIT` | No | `64kb` | Cap on parsed JSON bodies (a password or a settings row) |
| `MAX_CHUNK_BYTES` | No | `1048576` | Cap on one audio chunk; the recorder sends about a second at a time |
| `MAX_RECORDING_BYTES` | No | `67108864` | Cap on one recording's total buffered audio (64 MB) |
| `MAX_RECORDING_MS` | No | `7200000` | Wall-clock cap on one recording (2 hours) |
| `RECORDING_IDLE_MS` | No | `900000` | An abandoned recording is swept from memory after this long without a chunk (15 minutes) |
| `LOGIN_MAX_ATTEMPTS` | No | `5` | Failed logins allowed from one address within the window |
| `LOGIN_GLOBAL_MAX_ATTEMPTS` | No | `50` | Failed logins allowed across all addresses within the window (so rotating addresses does not help) |
| `LOGIN_WINDOW_MS` | No | `900000` | Login throttle window (15 minutes) |
| `DATABASE_PATH` | No | `data/transcripts.db` | SQLite file path |
| `FAILED_AUDIO_DIR` | No | `data/failed-audio` | where failed dictations keep their audio for 24 h (see Retention); empty turns it off |
| `BENCH_CAPTURE_FILE` | No | `/root/.config/streaming-dictation/bench-capture.json` | the bench-capture counter (`{"remaining": <int>}`); read at each finish, so arming needs no restart; empty turns capture off (see [Bench capture](#bench-capture-b6-real-voice-benchmark)) |
| `BENCH_CAPTURE_DIR` | No | `/var/lib/stt-bench/real-voice` | where bench capture keeps each armed recording; empty turns capture off |
| `FFMPEG_PATH` | No | `/usr/bin/ffmpeg` | ffmpeg used only to re-decode a recording the upstream transcribed in part (see Transcription Coverage); the absolute path is the default so the unit's `PATH` does not matter |
| `FORCE_AUDIO_NORMALISE` | No | off | `1` sends every dictation through the ffmpeg conversion — a laboratory switch for proving that path on a long real recording; leave it unset in production |

## Database

Default location:

```bash
/root/voicenotebot/streaming-dictation/backend/data/transcripts.db
```

Useful checks:

```bash
# Database file size
ls -lh /root/voicenotebot/streaming-dictation/backend/data/transcripts.db

# Transcript count
sqlite3 /root/voicenotebot/streaming-dictation/backend/data/transcripts.db \
  "SELECT COUNT(*) FROM transcripts;"

# Expired transcript count
sqlite3 /root/voicenotebot/streaming-dictation/backend/data/transcripts.db \
  "SELECT COUNT(*) FROM transcripts WHERE expires_at < datetime('now');"
```

### Backup

```bash
cp /root/voicenotebot/streaming-dictation/backend/data/transcripts.db \
   /backup/transcripts-$(date +%Y%m%d).db
```

### Who else reads it: the Wheelhouse (Claude app connector)

Since 2026-10-26 the Wheelhouse command centre (`/root/command-centre`) opens this file **read-only** so the owner's
Claude app can list and read dictations and send one word for word to an agent. Why: the Claude app's voice mode cuts
the owner off at the first pause, so long instructions are dictated here and handed on by id. It reads the
`transcripts` columns `id`, `created_at`, `duration_ms`, `cleaned_text`, `raw_text` and `status`; renaming those or
moving the file breaks only the Wheelhouse's dictation tools, which then say they cannot read the history. Details:
`/root/command-centre/docs/plans/DICTATIONS.md` and its `docs/DEPENDENCIES.md`.

Since the same day it also **records** through this app: the Wheelhouse's large session view has a mic whose audio
the centre forwards to `/api/recordings/*` with the local service token (`SERVICE_TOKEN_FILE`; transcripts and
settings stay password-only), and it may `POST /api/recordings/:id/abort` to drop an unfinished recording. Those
dictations are saved in this history like any other. Details: `/root/command-centre/docs/plans/LARGE-VIEW.md`.

## Retention Behaviour

- Retention applies to saved transcript history.
- Expired transcripts are deleted automatically: the sweep runs **hourly, and once at boot** (11 Nov 2026: the
  interval was weekly and there was no boot sweep, so a 14-day history could persist for about three weeks).
- `expires_at` is fixed when a transcript is saved, so changing the retention period affects newly saved
  transcripts; it does not rewrite the expiry of rows already stored.
- The default for a new install is **14 days** (`RETENTION_DAYS`, the `user_settings` row and the settings API
  agree).
- The retention period can be changed via env or settings API.
- In-progress recordings are **not** protected by the database; they live in memory until finish.
- **Failed dictations keep their audio for 24 hours** (owner, 30 Oct 2026), for every caller (this PWA, the
  Wheelhouse web UI and apps). A finish that heard no words, whose transcription failed outright, or whose
  transcription covered only part of the recording (`short-decode`, see below) is kept:
  `data/failed-audio/<id>.audio` (the chunks joined in arrival order) and `<id>.json` (reason, duration, each
  chunk's size, the sniffed container, and `headerChunks` — which chunks open with a container header; a header
  anywhere but chunk 0 means the chunks arrived out of order). Folder 0700, files 0600, pruned at boot and hourly.
  The log line is `failed_audio_kept`. Successful dictations keep no audio.

### Bench capture (B6 real-voice benchmark)

The owner agreed (14 Dec 2026) that the next ~15 Wheelhouse-app dictations, plus six scripted passages he reads, may
keep their audio **for the B6 real-voice benchmark only**. Bench capture is off unless armed, and it keeps completed
dictations too (unlike the failed-audio store):

- The counter file (`BENCH_CAPTURE_FILE`, default `/root/.config/streaming-dictation/bench-capture.json`) holds
  `{"remaining": <int>}`. While it is above 0, every `/finish` — success or failure — keeps the recording's original
  chunks and a `meta.json` in `BENCH_CAPTURE_DIR/<created-at>-<id>/`, then drops the count by one. Missing,
  unreadable, invalid or 0 means capture is off. The file is read at each finish, so arming and disarming need no
  restart.
- `meta.json` carries `id`, `created_at` (recording start), `duration_ms`, the chunk list with each chunk's file,
  size and sniffed container, `stt_model`, `used_fallback`, `raw_text`, `cleaned_text`, `cleanup_model` and
  `status`. The folder is 0700 and every file 0600. Nothing prunes it: after the benchmark, delete the folder
  yourself and disarm the counter.
- A capture error is logged as `bench_capture_failed` without any audio or transcript text and swallowed: it never
  changes, delays past the file write or fails the owner's dictation. An armed recording that was not kept (write
  error, unsafe id, or a destination inside a git repository — refused) leaves the count untouched. A folder without
  `meta.json` is an incomplete capture; ignore it.
- Log lines: `bench_capture_kept` (info, id, remaining, chunkCount), `bench_capture_refused` (warn, reason
  `inside-git-repo`/`unsafe-id`/`invalid-created-at`) and `bench_capture_failed` (warn, error). None carries audio or
  transcript text.
- **systemd caveat:** the unit runs with `ProtectSystem=strict` and `ReadWritePaths=` limited to `backend/data`, so
  the default counter and destination above are **not writable** as shipped. Either point both variables inside
  `backend/data`, or add a drop-in with `ReadWritePaths=/root/.config/streaming-dictation /var/lib/stt-bench` (the
  counter must be writable or the count never drops and capture keeps every dictation while armed).

Arm for 21 recordings (15 app dictations + 6 scripted passages), then check how many are left:

```bash
install -d -m 0700 /root/.config/streaming-dictation
printf '{"remaining": 21}\n' > /root/.config/streaming-dictation/bench-capture.json
chmod 0600 /root/.config/streaming-dictation/bench-capture.json
cat /root/.config/streaming-dictation/bench-capture.json   # {"remaining": 21}, dropping by one per finish
```

Disarm at any point (capture is off from the next finish):

```bash
printf '{"remaining": 0}\n' > /root/.config/streaming-dictation/bench-capture.json
```

## Transcription Coverage (long dictations, 11 Nov 2026)

A 3 min 15 s dictation on the Wheelhouse **Android** app came back as 739 characters — a bit more than a quarter
of what was said, ending mid-sentence — with no error and `status: completed`. The record is
`bea6cab5-6a1e-47e0-9341-703f0992d09c`: `duration_ms` 195,559, `stt_model` grok-voice-transcribe-2.0,
`used_fallback` 0, and 48 `/stream` posts (48 × 24,000 B ≈ 1.15 MB ≈ 191 s of the app's 48 kbit/s m4a), so the
whole file did arrive. The web composer's long dictations (WebM/Opus, streamed one chunk per second) were fine.

What was established on a disposable lab backend (never production):

- **xAI answers `200` with only the part of the audio it could decode**, and says how much it decoded in a
  `duration` field next to `text`. A recording whose container claims 278 s but whose media data stops at 56.7 s
  returns `{ text: <the first 56.7 s>, duration: 56.704 }` — no error, no warning. That is exactly the production
  shape (739 characters ≈ 57 s of speech, 4.0 chars per second of recording).
- **The container label is not the cause.** `stt.ts` has always posted every recording as `audio/webm` whatever
  arrived. A complete 278 s, 16 kHz mono, 48 kbit/s AAC/`.m4a` file with the phone's own atom layout
  (`ftyp`/`moov`-front/`free`/`mdat`) came back whole when labelled `audio/webm`: 45/45 sentences, 3,871 chars,
  13.9 chars/s. The host's local ASR accepted the same file with either label too. So sniffing the container to
  fix a label would have changed nothing; it was left alone.
- **Length and size are not the cause.** The same 278 s file (1.77 MB, 74 chunks) is transcribed whole.

What the backend now does (`/finish`, `src/routes/recordings.ts`):

1. xAI's `duration` is carried through as `STTResult.decodedSec`.
2. It is compared with the seconds the recording should hold — the server's `/start`→`/finish` clock, scaled to the
   chunks the transcript was made from (a speculative pass is reused only when it saw every chunk, so this is the full recording).
   `src/services/stt-coverage.ts`: a decode is short when it is more than 10 % (and more than 5 s) below that, so
   the Android app's few seconds of upload at Stop, and short dictations, are never false alarms.
3. **The retry changes the bytes** (`src/services/audio-normalise.ts`, `src/services/stt-recovery.ts`): a second
   identical request would decode the same part again, so ffmpeg re-decodes the whole recording to 16 kHz mono PCM
   WAV and slices it into ≤ 90 s parts (`-f segment`, 90 s), which are transcribed **concurrently (at most 4 parts
   in flight)** and stitched **by part index** with a space, so the text reads in the order the owner spoke whatever
   order the answers arrive in. Concurrency is not cosmetic: four sequential parts made a 3 min dictation's finish
   take ~40 s, four concurrent ones ~7.5 s (measured on the lab). WAV was chosen over FLAC/Opus because it has no
   container to misread and was proven on the lab against both xAI and the host's local ASR. ffmpeg runs only here,
   with a 60 s timeout, in a private temp dir that is always removed; if ffmpeg is missing or fails, the previous
   behaviour (one plain retry) stands. If a converted part's fallback chain throws, the dictation does **not** become
   an `stt-failed` error row: the first attempt's words are kept and the cut-short note added (`stt_short_decode_retry_failed`
   carries the part's error), so a recovery can never end worse than the attempt it was recovering.
4. ffmpeg's own decoded duration (`-progress pipe:1`) separates the two cases:
   - it decodes ≥ 90 % of the recording → the audio was complete and the upstream lost part of it; the converted
     transcript is used when it covers more, and the row is `completed` with no note;
   - it decodes only what the upstream did → **the audio in hand is short** (the phone side): log `stt_audio_short`
     with both durations and make no upstream call, because nothing upstream can recover audio that is not there.
5. A transcript that is still short is stored and returned as **`completed`** with the words that were heard and
   **one plain note line** appended after cleanup (never handed to the cleanup model):
   `[Dictation cut short: only the first 0:57 of 3:16 was transcribed. The rest of the recording was lost.]`
   The audio is kept by the failed-audio store (`reason: short-decode`) for 24 h. This is deliberate: an `error`
   row reaches the apps as the centre's `422 NO_WORDS` ("No words were heard"), which throws away the words the
   owner did get (owner, 2026-11-12).

Log lines to grep for: `stt_short_decode_retry` (warn, with `decodedSec`/`expectedSec`/`forced`), `stt_audio_short`
(warn — the recording itself is short; both durations), `stt_short_decode` (warn — the transcript is partial and
carries the note), `stt_short_decode_retry_failed` (ffmpeg unusable, or a converted part failed — both keep what was
heard), and `failed_audio_kept` with `reason: short-decode`.

The tiers that report no duration (the local ASR service, OpenAI gpt-transcribe) are never flagged, so the
fallback paths behave exactly as before.

Still open: *why* xAI decoded only 57 s of that complete 191 s file is not proven — the owner's audio was not kept
(the row completed before the failed-audio store could see it). The guard plus the conversion now answer the
question automatically on the next occurrence: `stt_audio_short` means the bytes on the wire were short (a
`wheelhouse-apps` recorder/upload matter — see the lane's proposal), while a recovered transcript means the file was
complete and the upstream was at fault. Either way the owner keeps the words that were heard plus one plain line
saying what is missing.

## Performance Notes

These are now part of normal runtime behaviour:
- warmup endpoint exists to reduce initial latency
- speculative transcription may begin before finish for longer recordings
- a transcript that covers only part of the recording is re-decoded with ffmpeg and transcribed in ≤ 90 s WAV
  parts; if the audio itself is short the words are kept with one plain note line and the audio is kept for 24 h
  (see Transcription Coverage above)
- API responses are intentionally `no-store`
- history polling is visibility-aware rather than constant in the background

These are expected behaviours, not bugs.

## Verification Commands

### Backend

```bash
cd /root/voicenotebot/streaming-dictation/backend
npm test
npm run typecheck
npm run lint
```

### Frontend

```bash
cd /root/voicenotebot/streaming-dictation/frontend
npm test
npm run typecheck
npm run build
```

## Current Known Verification Note

At the time of this documentation update:
- backend tests pass
- backend typecheck passes
- backend lint passes
- frontend tests pass
- frontend typecheck passes
- frontend build passes

## File Structure

```text
streaming-dictation/
├── backend/
│   ├── src/
│   ├── tests/
│   ├── data/
│   ├── .env.example          # template; the live file is /root/.config/voicenotebot/streaming-dictation.env
│   └── package.json
├── frontend/
│   ├── src/
│   ├── public/
│   └── package.json
├── scripts/
│   └── deploy.sh
└── systemd/
    └── streaming-dictation.service
```

---

## Appendix — Legacy runbook

Historical maintainer notes preserved at [`docs/MAINTAINER-RUNBOOK.md`](../../docs/MAINTAINER-RUNBOOK.md).
