import sys
import termios
import tty
import pytest
from claude_swap.appearance import detect_terminal_background

def test_ctrl_c_during_terminal_restore_propagates(monkeypatch):
    def interrupt(*args):
        raise KeyboardInterrupt()
    monkeypatch.setenv("TERM", "xterm")
    monkeypatch.delenv("TMUX", raising=False)
    monkeypatch.delenv("STY", raising=False)
    monkeypatch.setattr(sys.stdin, "isatty", lambda: True)
    monkeypatch.setattr(sys.stdout, "isatty", lambda: True)
    monkeypatch.setattr(sys.stdin, "fileno", lambda: 0)
    monkeypatch.setattr(termios, "tcgetattr", lambda fd: [])
    monkeypatch.setattr(tty, "setcbreak", lambda *args: (_ for _ in ()).throw(OSError()))
    monkeypatch.setattr(termios, "tcsetattr", interrupt)
    with pytest.raises(KeyboardInterrupt):
        detect_terminal_background()
