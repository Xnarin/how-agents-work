FROM python:3.12-slim

WORKDIR /repo

RUN pip install --no-cache-dir \
    pytest \
    freezegun \
    setuptools \
    wheel \
    setuptools_scm

COPY . /tmp/humanize_src
RUN SETUPTOOLS_SCM_PRETEND_VERSION=4.0.0 pip install --no-cache-dir --no-build-isolation --no-deps /tmp/humanize_src \
    && rm -rf /tmp/humanize_src /usr/local/lib/python3.12/site-packages/humanize

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/repo/src
