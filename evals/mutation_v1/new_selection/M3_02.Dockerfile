FROM python:3.12-slim
COPY requirements.txt /deps/requirements.txt
RUN pip install --no-cache-dir -r /deps/requirements.txt pytest pytest-asyncio hypothesis
