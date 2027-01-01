from graphify.file_slice import FileSlice, bisect_slice

def test_split_preserves_bounds(tmp_path):
    path = tmp_path / "doc.md"
    path.write_text("abcdef")
    left, right = bisect_slice(FileSlice(path, 0, 6, 0, 1))
    assert 0 < left.end == right.start < 6
