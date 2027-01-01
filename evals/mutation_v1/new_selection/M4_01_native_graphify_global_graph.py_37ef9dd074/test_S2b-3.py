import json
from graphify.global_graph import global_add, global_list
import networkx as nx

def test_first_repository_can_be_added(tmp_path):
    path = tmp_path / "graph.json"
    graph = nx.Graph()
    graph.add_edge("first", "second")
    path.write_text(json.dumps(nx.node_link_data(graph, edges="links")))
    result = global_add(path, "repo-a")
    assert result["nodes_added"] == 2
    assert "repo-a" in global_list()
