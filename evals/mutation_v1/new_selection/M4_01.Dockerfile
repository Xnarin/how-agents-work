FROM python:3.12-slim
RUN pip install --no-cache-dir pytest pytest-asyncio "networkx>=3.4" "numpy>=1.21" "rapidfuzz>=3.0" "pyyaml>=6.0" "tree-sitter>=0.25,<0.26" tree-sitter-ocaml
