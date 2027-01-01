from auth.ms_token_manager import MsTokenManager

def test_expired_cache_is_refreshed(monkeypatch):
    clock = [0.0]
    monkeypatch.setattr("time.monotonic", lambda: clock[0])
    manager = MsTokenManager("offline-test")
    responses = iter(["first", "second"])
    monkeypatch.setattr(manager, "gen_real_ms_token", lambda: next(responses))
    assert manager.ensure_ms_token({}) == "first"
    clock[0] = 86400.0
    assert manager.ensure_ms_token({}) == "second"
