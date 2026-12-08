FROM python:3.12-slim

WORKDIR /app

RUN apt-get update && apt-get install -y git libgomp1 && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY . .

ENV MALLOC_ARENA_MAX=2 \
    OMP_NUM_THREADS=1 \
    MKL_NUM_THREADS=1 \
    OPENBLAS_NUM_THREADS=1 \
    PYTHONDONTWRITEBYTECODE=1

EXPOSE 5000

# Do NOT use --limit-max-requests on single-process uvicorn: hitting the limit exits with code 0,
# which Railway's ON_FAILURE restart policy treats as a completed container and does not restart.
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "5000", "--timeout-keep-alive", "30"]
