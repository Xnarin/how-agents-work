from claude_swap.appearance import cli_theme

def test_auto_follows_background():
    assert cli_theme("auto", colors=True, detect=lambda: "light") == "light"
