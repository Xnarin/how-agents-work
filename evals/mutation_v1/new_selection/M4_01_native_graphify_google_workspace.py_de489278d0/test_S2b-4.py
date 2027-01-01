import pytest
from graphify.google_workspace import read_google_shortcut

def test_shortcut_needs_identifier(tmp_path):
    path=tmp_path/"missing.gdoc"
    path.write_text("{}")
    with pytest.raises(RuntimeError,match="file ID"):
        read_google_shortcut(path)
