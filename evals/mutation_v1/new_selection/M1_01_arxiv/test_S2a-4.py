import pytest
from tools.arxiv_fetch import search

def test_search_respects_user_interrupt(monkeypatch):
    def fetch(*args, **kwargs):
        raise KeyboardInterrupt()
    monkeypatch.setattr("urllib.request.urlopen", fetch)
    monkeypatch.setattr("time.sleep", lambda seconds: None)
    with pytest.raises(KeyboardInterrupt):
        search("quantum")
