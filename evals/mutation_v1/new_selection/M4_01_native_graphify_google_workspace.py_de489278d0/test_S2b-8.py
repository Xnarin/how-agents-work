import subprocess
from graphify.google_workspace import convert_google_workspace_file

def test_export_has_default_timeout(tmp_path,monkeypatch):
    path=tmp_path/"doc.gdoc"
    path.write_text('{"doc_id":"sample"}')
    monkeypatch.delenv("GRAPHIFY_GOOGLE_WORKSPACE_TIMEOUT",raising=False)
    monkeypatch.setattr("shutil.which",lambda name:"fake")
    def run(args,**kwargs):
        assert kwargs["timeout"]==120
        (kwargs["cwd"]/args[-1]).write_text("text")
        return subprocess.CompletedProcess(args,0,"","")
    monkeypatch.setattr("subprocess.run",run)
    assert convert_google_workspace_file(path,tmp_path/"out")
