from auth.ms_token_manager import MsTokenManager

def test_immediate_reuse(monkeypatch):
    manager = MsTokenManager("offline-test")
    calls=[]
    def fake():
        calls.append(1)
        return "fixture"
    monkeypatch.setattr(manager,"gen_real_ms_token",fake)
    assert manager.ensure_ms_token({})=="fixture"
    assert manager.ensure_ms_token({})=="fixture"
    assert len(calls)==1
