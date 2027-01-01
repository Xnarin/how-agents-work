FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends git gcc libc6-dev && rm -rf /var/lib/apt/lists/* && pip install --no-cache-dir uv
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUTF8=1 UV_NO_CACHE=1 UV_TORCH_BACKEND=cpu UV_LINK_MODE=hardlink GIT_LFS_SKIP_SMUDGE=1 GIT_TERMINAL_PROMPT=0 SETUPTOOLS_SCM_PRETEND_VERSION=99.0.0 POETRY_DYNAMIC_VERSIONING_BYPASS=99.0.0
