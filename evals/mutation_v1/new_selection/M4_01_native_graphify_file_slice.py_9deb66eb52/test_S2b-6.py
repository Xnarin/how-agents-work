from graphify.file_slice import is_splittable_text

def test_markdown_is_splittable(tmp_path):
    assert is_splittable_text(tmp_path / "doc.md")
