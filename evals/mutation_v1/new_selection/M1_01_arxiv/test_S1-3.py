import io
from tools.arxiv_fetch import search

def test_rate_limit_backoff(monkeypatch):
    replies = iter([b"Rate exceeded.", b"<feed/>"])
    delays = []
    monkeypatch.setattr("urllib.request.urlopen", lambda *a, **kw: io.BytesIO(next(replies)))
    monkeypatch.setattr("time.sleep", delays.append)
    assert search("paper") == []
    assert delays == [5]
