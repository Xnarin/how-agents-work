import io
from tools.arxiv_fetch import download

def test_transient_timeout_retries_download(tmp_path, monkeypatch):
    replies = iter([TimeoutError("busy"), io.BytesIO(b"%PDF-" + b"x" * 11000)])
    def fetch(*args, **kwargs):
        response = next(replies)
        if isinstance(response, Exception):
            raise response
        return response
    monkeypatch.setattr("urllib.request.urlopen", fetch)
    monkeypatch.setattr("time.sleep", lambda seconds: None)
    assert download("2401.12345", str(tmp_path))["skipped"] is False
