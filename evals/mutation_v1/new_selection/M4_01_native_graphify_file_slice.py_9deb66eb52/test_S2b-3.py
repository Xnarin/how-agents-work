from graphify.file_slice import FileSlice, make_full_slice

def test_slice_input_is_preserved(tmp_path):
    path = tmp_path / "doc.md"
    path.write_text("abcdefghij")
    ss = FileSlice(path, 2, 5, 0, 2)
    assert make_full_slice(ss) == ss
