import pytest
from graphify.google_workspace import convert_google_workspace_file

def test_export_failure_is_preserved_when_temp_file_was_removed(tmp_path,monkeypatch):
    path=tmp_path/"doc.gdoc"
    path.write_text('{"doc_id":"sample"}')
    def fail(id,mime,out,key):
        out.unlink()
        raise RuntimeError("export failed")
    monkeypatch.setattr("graphify.google_workspace._run_gws_export",fail)
    with pytest.raises(RuntimeError,match="export failed"):
        convert_google_workspace_file(path,tmp_path/"out")
