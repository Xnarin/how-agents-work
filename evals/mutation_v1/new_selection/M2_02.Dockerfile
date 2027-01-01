FROM python:3.12-slim
RUN pip install --no-cache-dir "textual>=8.2.8,<9" "truststore>=0.10.4" "pytest>=8.0,<9.2" "pytest-asyncio>=0.24" "pytest-xdist>=3.5"
COPY pyproject.toml README.md /build/
COPY src /build/src
RUN pip install --no-cache-dir --no-deps /build
ENV PYTEST_XDIST_AUTO_NUM_WORKERS=2
