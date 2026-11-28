# Pinned by digest (audit finding 12): a floating tag can pull a rebuilt, unreviewed base image. Update the digest
# deliberately, with a rebuild and a test run.
FROM python:3.11-slim@sha256:7032841967d07aa3353905945dc186901c89b6b319c61425f4439f677a4a8a34

# Set working directory
WORKDIR /app

# Install system dependencies for audio processing
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    && rm -rf /var/lib/apt/lists/*

# Copy shared utilities
COPY shared/ /app/shared/

# Copy worker code
COPY worker/ /app/worker/

# Copy root-level tasks module for RQ imports
COPY tasks.py /app/tasks.py

# Install Python dependencies. requirements.txt is pip-compile output with hashes, and --require-hashes refuses any
# package that is not exactly the reviewed one.
COPY worker/requirements.txt /app/
RUN pip install --no-cache-dir --require-hashes -r requirements.txt

# Set Python path
ENV PYTHONPATH=/app

# Memory limit per worker: 3GB (Whisper uses ~2GB per job)
# Run RQ worker with default queue
CMD ["rq", "worker", "--url", "redis://redis:6379", "default"]
