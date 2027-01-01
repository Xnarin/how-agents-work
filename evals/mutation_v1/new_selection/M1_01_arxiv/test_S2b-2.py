import io
from tools.arxiv_fetch import search

def test_missing_published_field_is_empty(monkeypatch):
    payload = b'<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>2401.12345</id></entry></feed>'
    monkeypatch.setattr("urllib.request.urlopen", lambda *a, **kw: io.BytesIO(payload))
    assert search("paper")[0]["published"] == ""
