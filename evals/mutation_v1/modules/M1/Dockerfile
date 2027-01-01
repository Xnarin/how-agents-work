FROM python:3.12-slim

WORKDIR /repo

RUN pip install --no-cache-dir \
    pytest \
    pytest-asyncio \
    pypika-tortoise \
    aiosqlite \
    anyio \
    iso8601 \
    pytz

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/repo
