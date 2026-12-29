FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1
RUN pip install --no-cache-dir pytest==8.3.5 pretend==1.0.9 hypothesis==6.131.0 tomli-w==1.2.0
WORKDIR /work
