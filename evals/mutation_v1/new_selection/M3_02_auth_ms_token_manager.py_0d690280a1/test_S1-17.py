from auth.ms_token_manager import MsTokenManager

def test_remote_error_cools_down(monkeypatch):
    calls = []
    def transport(request, **kwargs):
        if isinstance(request,str):
            calls.append(1)
        raise OSError("offline")
    monkeypatch.setattr("urllib.request.urlopen", transport)
    manager=MsTokenManager("offline-test",conf_url="https://example.invalid/config")
    assert manager.gen_real_ms_token() is None
    assert manager.gen_real_ms_token() is None
    assert len(calls)==1
