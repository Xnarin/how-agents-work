import pytest
from auth.ms_token_manager import MsTokenManager

def test_interrupt_is_not_suppressed(monkeypatch):
    attempts = []
    def failed(*args, **kwargs):
        attempts.append(1)
        if len(attempts) == 1:
            raise OSError("offline")
        raise KeyboardInterrupt()
    monkeypatch.setattr("urllib.request.urlopen", failed)
    manager = MsTokenManager("offline-test",conf_url="https://example.invalid/config")
    with pytest.raises(KeyboardInterrupt):
        manager.gen_real_ms_token()
