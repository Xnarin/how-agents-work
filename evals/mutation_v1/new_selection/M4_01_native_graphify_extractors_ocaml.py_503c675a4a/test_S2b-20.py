from graphify.extractors.ocaml import extract_ocaml

def test_module_alias_survives_nested_lookup(tmp_path):
    source = tmp_path / "alias.ml"
    source.write_text("module M = struct let f x = x end\nmodule A = M\nlet g x = A.f x\n")
    result = extract_ocaml(source)
    labels = {node["id"]:node["label"] for node in result["nodes"]}
    assert any(labels[e["source"]] == "g" and labels[e["target"]] == "f" for e in result["edges"] if e["relation"] == "calls")
