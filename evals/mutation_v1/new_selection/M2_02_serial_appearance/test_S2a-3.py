import builtins
import pytest
from claude_swap.appearance import detect_terminal_background

def test_ctrl_c_during_terminal_import_propagates(monkeypatch):
    original = builtins.__import__
    def importing(name, *a, **kw):
        if name == "termios":
            raise KeyboardInterrupt()
        return original(name, *a, **kw)
    monkeypatch.setenv("TERM", "xterm")
    monkeypatch.delenv("TMUX", raising=False)
    monkeypatch.delenv("STY", raising=False)
    monkeypatch.setattr(builtins, "__import__", importing)
    with pytest.raises(KeyboardInterrupt):
        detect_terminal_background()
