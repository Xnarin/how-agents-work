import json
from graphify.global_graph import global_path, global_list

def test_empty_manifest_is_accepted():
    folder = global_path().parent
    folder.mkdir(parents=True,exist_ok=True)
    manifest=folder / "global-manifest.json"
    manifest.write_text(json.dumps({"repos":{}}))
    assert global_list() == {}
    assert manifest.exists()
