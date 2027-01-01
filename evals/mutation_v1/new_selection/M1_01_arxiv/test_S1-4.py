import io
from tools.arxiv_fetch import download

def test_fresh_download_is_not_skipped(tmp_path, monkeypatch):
    monkeypatch.setattr("urllib.request.urlopen", lambda *a, **kw: io.BytesIO(b"%PDF-" + b"x"*11000))
    assert download("2401.12345", str(tmp_path))["skipped"] is False
