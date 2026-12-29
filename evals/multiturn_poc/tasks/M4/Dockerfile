FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1
RUN pip install --no-cache-dir pytest==9.1.1 anyio==4.15.1 httpx==0.28.1 "httpx2[zstd]==2.16.0" jinja2==3.1.6 itsdangerous==2.2.0 python-multipart==0.0.32 pyyaml==6.0.2 opentelemetry-api==1.31.1 opentelemetry-sdk==1.31.1 trio==0.34.0
WORKDIR /work
