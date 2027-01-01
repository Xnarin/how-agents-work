import io
from tools.arxiv_fetch import download

def test_download_reports_kibibytes(tmp_path, monkeypatch):
    payload = b"%PDF-" + b"x" * 11259
    monkeypatch.setattr("urllib.request.urlopen", lambda *a, **kw: io.BytesIO(payload))
    assert download("2401.12345", str(tmp_path))["size_kb"] == 11
