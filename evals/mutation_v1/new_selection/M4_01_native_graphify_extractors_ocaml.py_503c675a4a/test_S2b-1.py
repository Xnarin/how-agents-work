from graphify.extractors.ocaml import extract_ocaml

def test_missing_type_name_does_not_emit_unnamed_node(tmp_path):
    source = tmp_path / "partial.ml"
    source.write_text("type = Circle | Square\n")
    result = extract_ocaml(source)
    assert all(n["label"] for n in result["nodes"])
