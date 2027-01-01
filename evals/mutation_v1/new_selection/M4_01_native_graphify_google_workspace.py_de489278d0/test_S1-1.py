from graphify.google_workspace import read_google_shortcut

def test_shortcut_with_query_identifier(tmp_path):
    path = tmp_path/"record.gdoc"
    path.write_text('{"url":"https://example.invalid/?id=sample"}')
    assert read_google_shortcut(path)["file_id"]=="sample"
