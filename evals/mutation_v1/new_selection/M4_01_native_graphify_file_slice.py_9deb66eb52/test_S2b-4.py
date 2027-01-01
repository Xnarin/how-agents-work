from graphify.file_slice import FileSlice, expand_oversized_files

def test_precomputed_slice_is_preserved(tmp_path):
    path = tmp_path / "doc.md"
    path.write_text("abcdefghij")
    ss = FileSlice(path, 2, 5, 0, 2)
    assert expand_oversized_files([ss], max_chars=20) == [ss]
