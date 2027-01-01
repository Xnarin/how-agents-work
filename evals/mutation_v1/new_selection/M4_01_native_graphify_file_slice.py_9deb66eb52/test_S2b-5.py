from graphify.file_slice import FileSlice, is_complete_slice_coverage

def test_foreign_slice_does_not_cover_file(tmp_path):
    path = tmp_path / "doc.md"
    path.write_text("abc")
    other = FileSlice(tmp_path / "other.md", 0, 3, 0, 1)
    assert not is_complete_slice_coverage(path, [other])
