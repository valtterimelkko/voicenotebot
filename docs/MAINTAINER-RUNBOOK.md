> **Historical — superseded by [`docs/STREAMING-DICTATION/OPERATIONS.md`](./STREAMING-DICTATION/OPERATIONS.md). Kept as reference for the original private README.**

# Maintainer Runbook

This document preserves the original maintainer-facing operational guidance that used to live in the root README.

Use the public [`../README.md`](../README.md) for project overview, story, and adoption. Use this file when operating the original self-hosted setup.

## Repo shape

This repo contains two related but separate systems:

1. **Streaming Dictation** — the current browser-based PWA in `streaming-dictation/`
2. **Legacy Telegram Bot** — the Docker Compose + FastAPI + RQ pipeline in `webhook/`, `worker/`, `shared/`, `tests/`

Prefer treating **Streaming Dictation as the primary active product** unless the task is explicitly about the legacy Telegram bot.

## Maintainer quick commands

### Streaming Dictation backend

```bash
cd /root/voicenotebot/streaming-dictation/backend
npm test
npm run typecheck
npm run lint
```

### Streaming Dictation frontend

```bash
cd /root/voicenotebot/streaming-dictation/frontend
npm test
npm run typecheck
npm run build
```

### Service management

```bash
systemctl start streaming-dictation
systemctl status streaming-dictation
journalctl -u streaming-dictation -f
```

Deploy updates:

```bash
bash /root/voicenotebot/streaming-dictation/scripts/deploy.sh
```

Health check:

```bash
curl http://localhost:3100/health
```

### Legacy Telegram bot

> **Status: switched off on 2026-11-12 (owner decision).** The owner deleted the bot in Telegram, and its four
> containers (`voicenotebot-webhook`, `voicenotebot-worker-1`, `voicenotebot-worker-2`, `voicenotebot-redis`) were
> removed with `docker compose down`. Their `restart: always` policy means a plain `docker stop` would bring them back
> at the next reboot; with the containers removed, nothing recreates them. Streaming Dictation is **not** affected: it
> is a separate systemd service and uses none of these containers.
>
> What was kept: the code, the environment file, the `docker-compose.yml` and the Redis data volume (`voicenotebot_redis_data`). The
> Caddy route `/voicenotebot*` on the API host (which skipped Authelia) was removed later the same day (caddy-edge
> `eb87e7b`). Turning the bot back on also means restoring that route from caddy-edge history, with the owner's OK.
>
> **To turn it back on** (only with the owner's say-so): create a new bot with BotFather and put its token in
> `/root/.config/voicenotebot/legacy.env` (the old bot no longer exists; the file lives outside the repository,
> owner-only), then run the commands below and set the Telegram webhook to the API host's `/voicenotebot/webhook`
> path with `secret_token` set to the same `WEBHOOK_SECRET`. The webhook now validates that secret token, checks the
> sender allow-list (`ALLOWED_TELEGRAM_CHAT_IDS`/`ALLOWED_TELEGRAM_USER_IDS`) and applies body-size and rate limits.

Configure (secrets outside the repository tree, owner-only):

```bash
install -d -m 0700 /root/.config/voicenotebot
install -m 0600 /root/voicenotebot/.env.example /root/.config/voicenotebot/legacy.env
$EDITOR /root/.config/voicenotebot/legacy.env
```

`docker-compose.yml` reads `env_file: /root/.config/voicenotebot/legacy.env`.

Run:

```bash
docker compose up -d
docker compose ps
curl http://localhost:9999/health
```

### Pinned dependencies

The Python requirements and both Docker base images are pinned (audit finding 12). `worker/requirements.txt` and
`webhook/requirements.txt` are `pip-compile` output with hashes, and the Dockerfiles install them with
`--require-hashes`, so a rebuild either gets exactly the reviewed packages or fails. Do not edit the pinned files by
hand: change the loose spec in the matching `requirements.in`, regenerate, and review the diff.

```bash
pip install uv
cd /root/voicenotebot
uv pip compile worker/requirements.in  --generate-hashes --python-version 3.11 -o worker/requirements.txt
uv pip compile webhook/requirements.in --generate-hashes --python-version 3.11 -o webhook/requirements.txt
```

Both Dockerfiles take `python:3.11-slim` by digest. To move to a newer base image, resolve its digest deliberately and
rebuild — never replace the digest with a tag:

```bash
docker buildx imagetools inspect python:3.11-slim   # prints `Digest: sha256:...` for the multi-arch index
```

Logs:

```bash
docker logs -f voicenotebot-webhook
docker logs -f voicenotebot-worker-1
docker logs -f voicenotebot-worker-2
```

## Original operational notes

- Streaming Dictation was expected to run as a systemd service behind Caddy/HTTPS.
- Secure session-cookie behaviour depends on correct reverse-proxy handling.
- The frontend is an installable PWA shell, but it is not an offline-first app.
- Active in-progress recordings are currently held in memory on the backend.
- The legacy Redis queue is not intended to be exposed publicly.

## Security reminder

Secrets must live outside the repository tree, owner-only (`/root/.config/voicenotebot/`, 0700 directory and 0600
files, audit finding 11), and must never be committed or copied into the repository. The repository keeps only
`.env.example` templates.
