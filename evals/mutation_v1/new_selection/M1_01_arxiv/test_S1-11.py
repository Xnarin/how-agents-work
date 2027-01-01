import io
from tools.arxiv_fetch import main

def test_search_command_returns_success(monkeypatch):
    monkeypatch.setattr("urllib.request.urlopen", lambda *a, **kw: io.BytesIO(b"<feed/>"))
    assert main(["search", "paper"]) == 0
