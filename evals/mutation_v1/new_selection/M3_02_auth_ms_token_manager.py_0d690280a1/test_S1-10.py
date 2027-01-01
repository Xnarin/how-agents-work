from auth.ms_token_manager import MsTokenManager

def test_malformed_configuration_degrades_gracefully(monkeypatch):
    import io
    monkeypatch.setattr("urllib.request.urlopen", lambda *a,**kw: io.BytesIO(b"f2: {douyin: {msToken: 9}}"))
    manager=MsTokenManager("offline-test",conf_url="https://example.invalid/config")
    assert manager.gen_real_ms_token() is None
