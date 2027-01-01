from auth.ms_token_manager import MsTokenManager

def test_probe_reopens_at_backoff_deadline(monkeypatch):
    clock=[100.0]
    calls=[]
    monkeypatch.setattr("time.monotonic",lambda:clock[0])
    def transport(request,**kwargs):
        if isinstance(request,str):
            calls.append(1)
        raise OSError("offline")
    monkeypatch.setattr("urllib.request.urlopen",transport)
    manager=MsTokenManager("offline-test",conf_url="https://example.invalid/config")
    assert manager.gen_real_ms_token() is None
    clock[0]+=300
    assert manager.gen_real_ms_token() is None
    assert len(calls)==2
