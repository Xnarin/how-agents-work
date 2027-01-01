import pytest
from auth.ms_token_manager import MsTokenManager

def test_configuration_probe_at_deadline(monkeypatch):
    def interrupt(*args, **kwargs):
        raise KeyboardInterrupt()
    monkeypatch.setattr("time.monotonic", lambda: 0.0)
    monkeypatch.setattr("urllib.request.urlopen", interrupt)
    manager = MsTokenManager("offline-test",conf_url="https://example.invalid/config")
    with pytest.raises(KeyboardInterrupt):
        manager.gen_real_ms_token()
