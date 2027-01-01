FROM gitself-mut-m3-01v4:py312
RUN pip install --no-cache-dir "typer>=0.26.1" opentelemetry-exporter-otlp-proto-http
ADD source.tar /work/
WORKDIR /work
