import pytest
from tools.arxiv_fetch import download

def test_exhausted_download_reports_transport_failure(tmp_path, monkeypatch):
    def fetch(*args, **kwargs):
        raise TimeoutError("offline")
    monkeypatch.setattr("urllib.request.urlopen", fetch)
    monkeypatch.setattr("time.sleep", lambda seconds: None)
    with pytest.raises(RuntimeError, match="offline"):
        download("2401.12345", str(tmp_path))
