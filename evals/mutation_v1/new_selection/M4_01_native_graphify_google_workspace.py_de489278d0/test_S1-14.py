from graphify.google_workspace import convert_google_workspace_file

def test_whitespace_export_is_empty(tmp_path,monkeypatch):
    path=tmp_path/"doc.gslides"
    path.write_text('{"doc_id":"sample"}')
    monkeypatch.setattr("graphify.google_workspace._run_gws_export",lambda id,mime,out,key:out.write_text("  "))
    assert convert_google_workspace_file(path,tmp_path/"out",xlsx_to_markdown=lambda p:"  ") is None
