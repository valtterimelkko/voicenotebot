"""Log-redaction test for the OpenAI transcription client.

Audit finding 9 (voice-note transcript content in logs) has a residual on this path: OpenAI's transcription
response body is the transcript, so logging `content_preview=response.text[:200]` wrote the first 200 characters
of a private voice note into the worker's container log. The client must log its length only.
"""

from unittest.mock import patch

import pytest
import respx
from httpx import Response

from shared.openai_transcription_client import OpenAITranscriptionClient

TRANSCRIPTIONS_URL = "https://api.openai.com/v1/audio/transcriptions"

# Obviously invented text: the test asserts this never appears in a log call.
TRANSCRIPT_TEXT = "fake transcript words that must never reach a log line"


@pytest.fixture(autouse=True)
def _openai_key(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "test_openai_key_12345")


def _logged_values(mock_logger) -> str:
    values: list[str] = []
    for method in ("debug", "info", "warning", "error", "exception"):
        for call in getattr(mock_logger, method).call_args_list:
            values.extend(repr(arg) for arg in call.args)
            values.extend(repr(value) for value in call.kwargs.values())
            values.extend(call.kwargs.keys())
    return " ".join(values)


def test_transcription_response_logs_length_not_content(tmp_path):
    audio = tmp_path / "voice-note.wav"  # .wav skips the ffmpeg conversion path
    audio.write_bytes(b"RIFF....WAVEfake-audio")

    with respx.mock:
        respx.post(TRANSCRIPTIONS_URL).mock(
            return_value=Response(200, json={"text": TRANSCRIPT_TEXT})
        )
        client = OpenAITranscriptionClient()
        try:
            with patch("shared.openai_transcription_client.logger") as mock_logger:
                result = client.transcribe(str(audio))
        finally:
            client.close()

    assert result == TRANSCRIPT_TEXT

    logged = _logged_values(mock_logger)
    assert TRANSCRIPT_TEXT not in logged
    assert "content_preview" not in logged
    # Diagnosis survives without the text: the response length and the transcript length are logged.
    assert any(
        isinstance(call.kwargs.get("content_length"), int) and call.kwargs["content_length"] > 0
        for call in mock_logger.debug.call_args_list
    )
    assert any(
        call.kwargs.get("transcript_length") == len(TRANSCRIPT_TEXT)
        for call in mock_logger.info.call_args_list
    )
