FROM python:3.12-slim
RUN pip install --no-cache-dir "starlette>=1.6.0" "pydantic>=2.9.0" "typing-extensions>=4.8.0" pytest pytest-asyncio inline-snapshot httpx httpx2 python-multipart "pwdlib[argon2]" PyJWT
