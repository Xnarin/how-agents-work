from claude_swap.appearance import cli_should_probe

def test_json_never_probes(monkeypatch):
    assert cli_should_probe(["status", "--json"], colors_enabled=True) is False
