FROM gitself-mut-m3-01v3:py312
RUN pip install --no-cache-dir "pytest-xdist[psutil]>=3.0.2" pytest-cov
