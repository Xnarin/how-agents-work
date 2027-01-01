import pytest
from urllib.error import HTTPError
from tools.arxiv_fetch import search

def test_terminal_http_rate_limit_retains_cause(monkeypatch):
    def fetch(req, **kwargs):
        raise HTTPError(req.full_url, 429, "too many requests", {}, None)
    monkeypatch.setattr("urllib.request.urlopen", fetch)
    monkeypatch.setattr("time.sleep", lambda seconds: None)
    with pytest.raises(RuntimeError, match="429"):
        search("paper")
