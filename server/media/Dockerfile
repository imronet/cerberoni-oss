FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
WORKDIR /app

# Build with repository root as context:
#   docker build -f server/media/Dockerfile -t cerberoni-media-worker .
COPY server/media/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt \
    && useradd --system --user-group --no-create-home worker

COPY --chmod=0644 server/auth/worker.py server/auth/library_actions.py server/auth/permissions.py ./
USER worker
CMD ["python", "worker.py"]
