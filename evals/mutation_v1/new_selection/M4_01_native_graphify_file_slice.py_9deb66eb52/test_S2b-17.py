from graphify.file_slice import unit_path

def test_path_round_trip(tmp_path):
    path = tmp_path / "doc.md"
    assert unit_path(path) == path
