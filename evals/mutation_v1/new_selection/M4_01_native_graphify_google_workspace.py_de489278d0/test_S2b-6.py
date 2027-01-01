from graphify.google_workspace import convert_google_workspace_file

def test_falsey_callable_can_convert(tmp_path,monkeypatch):
    class Converter:
        def __bool__(self):
            return False
        def __call__(self,path):
            return "converted"
    path=tmp_path/"sheet.gsheet"
    path.write_text('{"doc_id":"sample"}')
    monkeypatch.setattr("graphify.google_workspace._run_gws_export",lambda id,mime,out,key:out.write_bytes(b"fixture"))
    result=convert_google_workspace_file(path,tmp_path/"out",xlsx_to_markdown=Converter())
    assert "converted" in result.read_text()
