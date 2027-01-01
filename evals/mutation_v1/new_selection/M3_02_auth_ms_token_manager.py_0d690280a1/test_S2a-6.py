import pytest
from auth.ms_token_manager import MsTokenManager

def test_interrupt_is_not_suppressed(monkeypatch):
    def failed(*args, **kwargs):
        raise KeyboardInterrupt()
    monkeypatch.setattr("urllib.request.urlopen", failed)
    manager = MsTokenManager("offline-test",conf_url="https://example.invalid/config")
    with pytest.raises(KeyboardInterrupt):
        manager.gen_real_ms_token()
