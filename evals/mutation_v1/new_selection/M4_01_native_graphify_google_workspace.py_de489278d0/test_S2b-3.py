from graphify.google_workspace import convert_google_workspace_file

def test_empty_shortcut_url_is_blank(tmp_path,monkeypatch):
    path=tmp_path/"doc.gdoc"
    path.write_text('{"doc_id":"sample"}')
    monkeypatch.setattr("graphify.google_workspace._run_gws_export",lambda id,mime,out,key:out.write_text("text"))
    result=convert_google_workspace_file(path,tmp_path/"output")
    assert 'source_url: ""' in result.read_text()
