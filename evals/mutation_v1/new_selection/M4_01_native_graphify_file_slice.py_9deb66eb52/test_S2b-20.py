from graphify.file_slice import unit_source_text

def test_empty_text_stays_empty(tmp_path):
    path = tmp_path / "doc.md"
    path.write_text("")
    assert unit_source_text(path) == ""
    assert unit_source_text(path) == ""
