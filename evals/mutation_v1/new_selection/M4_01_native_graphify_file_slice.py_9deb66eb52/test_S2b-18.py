from graphify.file_slice import is_splittable_text

def test_uppercase_md_is_splittable(tmp_path):
    assert is_splittable_text(tmp_path / "doc.MD")
