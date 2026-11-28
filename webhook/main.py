"""
VoiceNote Bot Webhook Service

FastAPI application that receives Telegram webhook updates,
validates voice messages, and enqueues transcription jobs to RQ.
"""

import hmac
import json
import os
import sys
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request, status
from fastapi.responses import JSONResponse
from redis import Redis
from rq import Queue

# Add parent directory to path for shared imports
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from shared.logger import get_logger
from shared.telegram_client import TelegramClient

logger = get_logger(__name__)

# Configuration
REDIS_URL = os.getenv("REDIS_URL", "redis://localhost:6379/0")
QUEUE_NAME = "default"
JOB_FUNCTION = "tasks.process_voice_note"

# Webhook authentication and abuse limits (audit finding 2, 2026-11-27). The public webhook used to accept any
# JSON shaped like a Telegram voice update, so anyone could flood the queue and spend bot quota. Telegram sends the
# `X-Telegram-Bot-Api-Secret-Token` header set with `setWebhook(secret_token=...)`; it must equal WEBHOOK_SECRET.
WEBHOOK_SECRET = os.getenv("WEBHOOK_SECRET", "")
SECRET_TOKEN_HEADER = "X-Telegram-Bot-Api-Secret-Token"

# The owner's own chat/user ids. Both lists failing empty means nobody is allowed: fail closed, never open.
def _id_set(raw: str) -> set[int]:
    ids: set[int] = set()
    for part in raw.replace(" ", "").split(","):
        if not part:
            continue
        try:
            ids.add(int(part))
        except ValueError:
            logger.warning("invalid_id_in_webhook_allow_list", value=part)
    return ids


ALLOWED_CHAT_IDS = _id_set(os.getenv("ALLOWED_TELEGRAM_CHAT_IDS", ""))
ALLOWED_USER_IDS = _id_set(os.getenv("ALLOWED_TELEGRAM_USER_IDS", ""))

# Telegram updates are small; anything larger is not an update we need to parse.
MAX_WEBHOOK_BODY_BYTES = int(os.getenv("MAX_WEBHOOK_BODY_BYTES", str(64 * 1024)))
WEBHOOK_RATE_LIMIT_PER_MINUTE = int(os.getenv("WEBHOOK_RATE_LIMIT_PER_MINUTE", "60"))
WEBHOOK_RATE_LIMIT_GLOBAL_PER_MINUTE = int(os.getenv("WEBHOOK_RATE_LIMIT_GLOBAL_PER_MINUTE", "240"))
RATE_LIMIT_WINDOW_SECONDS = 60.0


class FixedWindowRateLimiter:
    """A tiny in-process limiter: at most `limit` events per `window_seconds` for each key.

    Good enough for a single-container webhook: the point is to stop a flood, not to meter fairly. A restart clears
    it, which only ever gives an attacker a fresh budget, never a bypass of the secret check.
    """

    def __init__(self, limit: int, window_seconds: float = RATE_LIMIT_WINDOW_SECONDS) -> None:
        self.limit = limit
        self.window_seconds = window_seconds
        self._events: dict[str, list[float]] = {}

    def allow(self, key: str, now: float | None = None) -> bool:
        if self.limit <= 0:
            return True
        now = time.monotonic() if now is None else now
        recent = [stamp for stamp in self._events.get(key, []) if now - stamp < self.window_seconds]
        if len(recent) >= self.limit:
            self._events[key] = recent
            return False
        recent.append(now)
        self._events[key] = recent
        return True

    def reset(self) -> None:
        self._events.clear()


ip_rate_limiter = FixedWindowRateLimiter(WEBHOOK_RATE_LIMIT_PER_MINUTE)
global_rate_limiter = FixedWindowRateLimiter(WEBHOOK_RATE_LIMIT_GLOBAL_PER_MINUTE)


def reset_rate_limits() -> None:
    """Clear the counters (tests, and a deliberate unblock after a mistake)."""
    ip_rate_limiter.reset()
    global_rate_limiter.reset()


def secret_token_matches(provided: str | None) -> bool:
    """Constant-time comparison of the Telegram secret token with the configured one.

    An unconfigured WEBHOOK_SECRET matches nothing: the service refuses to accept updates rather than accept all.
    """
    if not WEBHOOK_SECRET or provided is None:
        return False
    try:
        return hmac.compare_digest(provided, WEBHOOK_SECRET)
    except TypeError:
        # Non-ASCII header value: compare_digest only accepts ASCII strings.
        return False


def sender_allowed(chat_id: int | None, user_id: int | None) -> bool:
    """True when the sender is on the configured allow-list.

    An empty allow-list allows nobody: a misconfigured service must reject updates, not accept the world.
    """
    if not ALLOWED_CHAT_IDS and not ALLOWED_USER_IDS:
        return False
    if ALLOWED_CHAT_IDS and chat_id not in ALLOWED_CHAT_IDS:
        return False
    if ALLOWED_USER_IDS and user_id not in ALLOWED_USER_IDS:
        return False
    return True


def client_ip(request: Request) -> str:
    """The caller's address, as the ASGI server resolved it (uvicorn honours proxy headers from a local proxy)."""
    return request.client.host if request.client else "unknown"

# Global Telegram client instance (initialized in lifespan)
telegram_client: TelegramClient | None = None


def get_redis_connection() -> Redis:
    """Create and return Redis connection."""
    try:
        return Redis.from_url(REDIS_URL, socket_connect_timeout=5)
    except Exception as e:
        logger.error("Failed to connect to Redis", error=str(e), redis_url=REDIS_URL)
        raise


def get_queue() -> Queue:
    """Create and return RQ queue."""
    redis = get_redis_connection()
    return Queue(name=QUEUE_NAME, connection=redis)


async def send_transcribing_message(chat_id: int) -> None:
    """Send 'Transcribing...' message to user."""
    global telegram_client
    try:
        if telegram_client is None:
            telegram_client = TelegramClient()
        await telegram_client.send_message(chat_id=chat_id, text="🎙️ Transcribing...")
        logger.debug("transcribing_message_sent", chat_id=chat_id)
    except Exception as e:
        logger.warning("failed_to_send_transcribing_message", chat_id=chat_id, error=str(e))
        # Don't raise - this is non-critical


def enqueue_transcription_job(
    file_id: str,
    chat_id: int,
    message_id: int | None = None,
) -> str | None:
    """Enqueue voice transcription job to RQ."""
    try:
        queue = get_queue()
        job = queue.enqueue(
            JOB_FUNCTION,
            file_id=file_id,
            chat_id=chat_id,
            message_id=message_id,
            job_timeout=600,  # 10 minutes for long voice notes
        )
        logger.info(
            "transcription_job_enqueued",
            job_id=job.id,
            file_id=file_id,
            chat_id=chat_id,
        )
        return job.id
    except Exception as e:
        logger.error(
            "failed_to_enqueue_job",
            error=str(e),
            file_id=file_id,
            chat_id=chat_id,
        )
        return None


def is_voice_message(update: dict) -> bool:
    """Check if update contains a voice message."""
    if not isinstance(update, dict):
        return False
    message = update.get("message")
    if not isinstance(message, dict):
        return False
    return "voice" in message


def extract_voice_data(update: dict) -> dict | None:
    """Extract voice message data from update."""
    try:
        message = update.get("message", {})
        voice = message.get("voice", {})
        sender = message.get("from") or {}
        return {
            "file_id": voice.get("file_id"),
            "chat_id": message.get("chat", {}).get("id"),
            "message_id": message.get("message_id"),
            "user_id": sender.get("id") if isinstance(sender, dict) else None,
        }
    except Exception as e:
        logger.warning("failed_to_extract_voice_data", error=str(e))
        return None


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Application lifespan handler."""
    global telegram_client
    
    logger.info("webhook_service_starting", redis_url=REDIS_URL, queue=QUEUE_NAME)
    
    # Initialize Telegram client
    try:
        telegram_client = TelegramClient()
        logger.info("telegram_client_initialized")
    except Exception as e:
        logger.error("failed_to_initialize_telegram_client", error=str(e))
    
    # Test Redis connection on startup
    try:
        redis = get_redis_connection()
        redis.ping()
        logger.info("redis_connection_verified")
    except Exception as e:
        logger.error("redis_connection_failed", error=str(e))
    
    yield
    
    # Cleanup
    if telegram_client:
        await telegram_client.close()
    logger.info("webhook_service_shutdown")


app = FastAPI(
    title="VoiceNote Bot Webhook",
    description="Telegram webhook handler for voice message transcription",
    version="1.0.0",
    lifespan=lifespan,
)


@app.get("/health")
async def health_check():
    """Health check endpoint."""
    try:
        redis = get_redis_connection()
        redis.ping()
        redis_status = "connected"
    except Exception as e:
        redis_status = f"error: {str(e)}"
    
    return {
        "status": "healthy",
        "redis": redis_status,
        "queue": QUEUE_NAME,
    }


@app.post("/webhook")
async def webhook_handler(request: Request):
    """
    Handle Telegram webhook updates.
    
    - Accepts Telegram Update JSON
    - Validates it's a voice message
    - Ignores non-voice messages (returns 200 OK silently)
    - Enqueues job to RQ for voice transcription
    - Sends 'Transcribing...' message to user
    - Returns immediately (async processing)
    """
    # 1) Authenticate: Telegram's secret token, compared in constant time.
    if not WEBHOOK_SECRET:
        logger.error("webhook_secret_not_configured")
        return JSONResponse(
            status_code=status.HTTP_403_FORBIDDEN,
            content={"ok": False, "error": "Webhook is not configured"},
        )
    provided_secret = request.headers.get(SECRET_TOKEN_HEADER)
    if provided_secret is None:
        logger.warning("webhook_secret_token_missing", client_ip=client_ip(request))
        return JSONResponse(
            status_code=status.HTTP_401_UNAUTHORIZED,
            content={"ok": False, "error": "Missing secret token"},
        )
    if not secret_token_matches(provided_secret):
        logger.warning("webhook_secret_token_mismatch", client_ip=client_ip(request))
        return JSONResponse(
            status_code=status.HTTP_403_FORBIDDEN,
            content={"ok": False, "error": "Invalid secret token"},
        )

    # 2) Throttle before doing any work: a per-caller budget plus a global one.
    if not ip_rate_limiter.allow(client_ip(request)) or not global_rate_limiter.allow("global"):
        logger.warning("webhook_rate_limited", client_ip=client_ip(request))
        return JSONResponse(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            content={"ok": False, "error": "Too many requests"},
            headers={"Retry-After": str(int(RATE_LIMIT_WINDOW_SECONDS))},
        )

    # 3) Bound the body before parsing it.
    declared_length = request.headers.get("content-length")
    if declared_length is not None and declared_length.isdigit() and int(declared_length) > MAX_WEBHOOK_BODY_BYTES:
        logger.warning("webhook_body_too_large", client_ip=client_ip(request))
        return JSONResponse(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            content={"ok": False, "error": "Request body too large"},
        )

    try:
        raw_body = await request.body()
    except Exception as e:
        logger.warning("failed_to_read_webhook_body", error=str(e))
        return JSONResponse(
            status_code=status.HTTP_400_BAD_REQUEST,
            content={"ok": False, "error": "Invalid request body"},
        )
    if len(raw_body) > MAX_WEBHOOK_BODY_BYTES:
        logger.warning("webhook_body_too_large", client_ip=client_ip(request), body_bytes=len(raw_body))
        return JSONResponse(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            content={"ok": False, "error": "Request body too large"},
        )

    try:
        update = json.loads(raw_body)
    except Exception as e:
        logger.warning("failed_to_parse_webhook_json", error=str(e))
        return JSONResponse(
            status_code=status.HTTP_400_BAD_REQUEST,
            content={"ok": False, "error": "Invalid JSON"},
        )

    try:
        update_id = update.get("update_id", "unknown")
        logger.debug("webhook_received", update_id=update_id)
    
        # Check if this is a voice message
        if not is_voice_message(update):
            logger.debug("ignoring_non_voice_message", update_id=update_id)
            return JSONResponse(
                status_code=status.HTTP_200_OK,
                content={"ok": True, "ignored": True},
            )
    
        # Extract voice data
        voice_data = extract_voice_data(update)
        if not voice_data or not voice_data.get("file_id"):
            logger.warning("could_not_extract_voice_data", update_id=update_id)
            return JSONResponse(
                status_code=status.HTTP_200_OK,
                content={"ok": True, "ignored": True, "reason": "no_voice_data"},
            )
    
        file_id = voice_data["file_id"]
        chat_id = voice_data["chat_id"]
        message_id = voice_data["message_id"]
        user_id = voice_data.get("user_id")

        # 4) Only the owner's own chat/user may enqueue work.
        if not sender_allowed(chat_id, user_id):
            logger.warning(
                "webhook_sender_not_allowed",
                update_id=update_id,
                chat_id=chat_id,
                user_id=user_id,
            )
            return JSONResponse(
                status_code=status.HTTP_403_FORBIDDEN,
                content={"ok": False, "error": "Sender not allowed"},
            )
    
        logger.info(
            "processing_voice_message",
            file_id=file_id,
            chat_id=chat_id,
            message_id=message_id,
        )
    
        # Enqueue transcription job
        job_id = enqueue_transcription_job(
            file_id=file_id,
            chat_id=chat_id,
            message_id=message_id,
        )
    
        if not job_id:
            logger.error("failed_to_enqueue_job", file_id=file_id)
            return JSONResponse(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                content={"ok": False, "error": "Failed to enqueue job"},
            )
    
        # Send "Transcribing..." message asynchronously (don't await, don't block)
        import asyncio
        asyncio.create_task(send_transcribing_message(chat_id))
    
        logger.info(
            "webhook_processed_successfully",
            job_id=job_id,
            file_id=file_id,
            chat_id=chat_id,
        )
    
        # Return immediately - processing is async via RQ
        return JSONResponse(
            status_code=status.HTTP_200_OK,
            content={"ok": True, "job_id": job_id},
        )
    

    except Exception as e:
        logger.exception("unexpected_error_in_webhook_handler", error=str(e))
        return JSONResponse(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            content={"ok": False, "error": "Internal server error"},
        )

if __name__ == "__main__":
    import uvicorn
    port = int(os.getenv("WEBHOOK_PORT", "8000"))
    host = os.getenv("WEBHOOK_HOST", "0.0.0.0")
    uvicorn.run(app, host=host, port=port)
