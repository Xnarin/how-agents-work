import io
from urllib.error import HTTPError
from tools.arxiv_fetch import search

def test_missing_curl_still_retries_406(monkeypatch):
    calls = []
    def fetch(req, **kwargs):
        calls.append(req)
        if len(calls) == 1:
            raise HTTPError(req.full_url, 406, "blocked", {}, None)
        return io.BytesIO(b"<feed/>")
    monkeypatch.setenv("PATH", "")
    monkeypatch.setattr("urllib.request.urlopen", fetch)
    monkeypatch.setattr("time.sleep", lambda seconds: None)
    assert search("paper") == []
    assert len(calls) == 2
