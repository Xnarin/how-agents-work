FROM python:3.12-slim

WORKDIR /repo

RUN pip install --no-cache-dir \
    pytest \
    python-dateutil

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/repo
