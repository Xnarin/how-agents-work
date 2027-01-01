import pytest
from graphify.global_graph import global_add

def test_missing_graph_reports_specific_error(tmp_path):
    with pytest.raises(FileNotFoundError,match="graph not found"):
        global_add(tmp_path/"missing.json","repo")
