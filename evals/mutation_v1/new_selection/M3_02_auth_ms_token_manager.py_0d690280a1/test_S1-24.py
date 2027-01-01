from auth.ms_token_manager import MsTokenManager

def test_milliseconds_match_clock(monkeypatch):
    calls = []
    def transport(request, **kwargs):
        calls.append(request)
        raise OSError("offline")
    monkeypatch.setattr("urllib.request.urlopen", transport)
    monkeypatch.setattr("time.time", lambda: 42.0)
    manager = MsTokenManager("offline-test",conf_url="https://example.invalid/config")
    assert manager.gen_real_ms_token() is None
    assert b"42000" in calls[-1].data
