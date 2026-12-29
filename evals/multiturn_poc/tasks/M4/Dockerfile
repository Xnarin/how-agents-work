FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1
RUN pip install --no-cache-dir pytest==8.3.5 anyio==4.9.0 httpx==0.28.1 httpx2==2.6.0
WORKDIR /work
