# Pinned by digest (audit finding 12): a floating tag can pull a rebuilt, unreviewed base image. Update the digest
# deliberately, with a rebuild and a test run.
FROM python:3.11-slim@sha256:7032841967d07aa3353905945dc186901c89b6b319c61425f4439f677a4a8a34

WORKDIR /app

# Install system dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc \
    curl \
    && rm -rf /var/lib/apt/lists/*

# Copy requirements first for better caching. requirements.txt is pip-compile output with hashes, and
# --require-hashes refuses any package that is not exactly the reviewed one.
COPY webhook/requirements.txt ./
RUN pip install --no-cache-dir --require-hashes -r requirements.txt

# Copy shared module and webhook service
COPY shared/ ./shared/
COPY webhook/ ./webhook/

# Install shared dependencies if they exist
RUN if [ -f shared/requirements.txt ]; then pip install --no-cache-dir -r shared/requirements.txt; fi

# Change to webhook directory for imports
WORKDIR /app/webhook

# Expose port
EXPOSE 8000

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
    CMD python -c "import httpx; httpx.get('http://localhost:8000/health').raise_for_status()" || exit 1

# Run the application
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
