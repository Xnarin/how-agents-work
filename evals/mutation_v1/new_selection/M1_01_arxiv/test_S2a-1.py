import pytest
from tools.arxiv_fetch import download

def test_corrupt_cache_is_rejected_and_removed(tmp_path):
    cached = tmp_path / "2401.12345.pdf"
    cached.write_bytes(b"not a PDF")
    with pytest.raises(ValueError):
        download("2401.12345", str(tmp_path))
    assert not cached.exists()
