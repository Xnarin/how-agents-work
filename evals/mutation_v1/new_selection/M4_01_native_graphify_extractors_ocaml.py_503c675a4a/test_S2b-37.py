from graphify.extractors.ocaml import extract_ocaml

def test_nested_calls_are_resolved(tmp_path):
    source = tmp_path / "calls.ml"
    source.write_text("let f x = x\nlet g x = f x\n")
    result = extract_ocaml(source)
    labels = {node["id"]:node["label"] for node in result["nodes"]}
    assert any(labels[e["source"]] == "g" and labels[e["target"]] == "f" for e in result["edges"] if e["relation"] == "calls")
