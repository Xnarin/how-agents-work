import asyncio
import pytest
from fastapi.security import SecurityScopes
from docs_src.security.tutorial005 import get_current_user

def test_decoder_interrupt_is_not_reported_as_bad_credentials(monkeypatch):
    def interrupted(*args, **kwargs):
        raise KeyboardInterrupt()
    monkeypatch.setattr("jwt.decode", interrupted)
    with pytest.raises(KeyboardInterrupt):
        asyncio.run(get_current_user(SecurityScopes(), "opaque"))

