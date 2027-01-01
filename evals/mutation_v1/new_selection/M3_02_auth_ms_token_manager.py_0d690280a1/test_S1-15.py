import io
from auth.ms_token_manager import MsTokenManager

def test_refresh_after_one_hour(monkeypatch):
    clock = [100.0]
    calls = []
    monkeypatch.setattr("time.time", lambda: clock[0])
    monkeypatch.setattr("time.monotonic", lambda: clock[0])
    def transport(request, **kwargs):
        if isinstance(request,str):
            calls.append(1)
            return io.BytesIO(b"f2: {douyin: {msToken: {url: 'https://example.invalid/', magic: 1, version: 1, dataType: 1, strData: sample, ulr: sample}}}")
        raise OSError("offline")
    monkeypatch.setattr("urllib.request.urlopen", transport)
    manager=MsTokenManager("offline-test",conf_url="https://example.invalid/config")
    assert manager.gen_real_ms_token() is None
    clock[0]+=3600
    assert manager.gen_real_ms_token() is None
    assert len(calls)==2
