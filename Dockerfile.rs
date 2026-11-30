FROM python:3.11-slim

# Installa dipendenze di sistema per psycopg2
RUN apt-get update && apt-get install -y --no-install-recommends \
    libpq-dev gcc \
    && rm -rf /var/lib/apt/lists/*

# Copia e installa dipendenze Python
COPY requirements-rs.txt /tmp/requirements-rs.txt
RUN pip install --no-cache-dir --upgrade pip \
    && pip install --no-cache-dir -r /tmp/requirements-rs.txt

WORKDIR /app
