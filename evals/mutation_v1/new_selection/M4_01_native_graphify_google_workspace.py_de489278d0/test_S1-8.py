from graphify.google_workspace import convert_google_workspace_file

def test_frontmatter_preserves_escaped_characters(tmp_path,monkeypatch):
    path=tmp_path/"doc.gdoc"
    path.write_text(r'{"doc_id":"sample\u0085"}')
    monkeypatch.setattr("graphify.google_workspace._run_gws_export",lambda id,mime,out,key:out.write_text("text"))
    result=convert_google_workspace_file(path,tmp_path/"output")
    assert r'google_file_id: "sample\x85"' in result.read_text()
