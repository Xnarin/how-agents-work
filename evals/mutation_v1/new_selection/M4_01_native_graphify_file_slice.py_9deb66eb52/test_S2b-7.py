from graphify.file_slice import make_full_slice

def test_code_is_not_splittable(tmp_path):
    path = tmp_path / "doc.py"
    path.write_text("print(1)")
    assert make_full_slice(path) is None
