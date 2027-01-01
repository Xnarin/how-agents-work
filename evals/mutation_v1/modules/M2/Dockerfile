FROM python:3.12-slim

WORKDIR /repo

RUN pip install --no-cache-dir \
    pytest \
    pytest-asyncio \
    pytest-httpx \
    aiosqlite \
    fake-useragent \
    httpx \
    loguru \
    pyotp \
    beautifulsoup4 \
    py-machineid \
    curl-cffi

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/repo
