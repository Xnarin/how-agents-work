from auth.ms_token_manager import MsTokenManager

def test_initial_retry_deadline_is_inclusive(monkeypatch):
    monkeypatch.setattr("time.monotonic", lambda: 0.0)
    manager = MsTokenManager("offline-test")
    monkeypatch.setattr(manager, "gen_real_ms_token", lambda: "fixture")
    monkeypatch.setattr(manager, "gen_false_ms_token", lambda: "fallback")
    assert manager.ensure_ms_token({}) == "fixture"
