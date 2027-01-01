from graphify.file_slice import FileSlice, expand_oversized_files

def test_code_slice_is_not_split(tmp_path):
    path = tmp_path / "source.py"
    path.write_text("print(1)\n" * 20)
    item = FileSlice(path,0,180,0,1)
    assert expand_oversized_files([item],max_chars=20) == [item]
