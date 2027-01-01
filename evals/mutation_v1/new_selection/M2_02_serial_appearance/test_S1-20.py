from claude_swap.appearance import cli_should_probe

def test_colored_status_can_probe():
    assert cli_should_probe(["status"], colors_enabled=True) is True
