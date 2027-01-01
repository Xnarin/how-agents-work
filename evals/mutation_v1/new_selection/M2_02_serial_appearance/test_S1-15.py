from claude_swap.appearance import resolve_theme

def test_fixed_theme_is_preserved():
    assert resolve_theme("light") == "light"
