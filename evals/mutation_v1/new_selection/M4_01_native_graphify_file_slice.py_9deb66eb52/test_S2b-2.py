from graphify.file_slice import is_complete_slice_coverage

def test_empty_slices_are_not_complete(tmp_path):
    path = tmp_path / "doc.md"
    path.write_text("a")
    assert not is_complete_slice_coverage(path, [])
