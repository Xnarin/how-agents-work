import sys
import termios
import tty
from claude_swap.appearance import detect_terminal_background

def test_empty_terminal_reply_has_no_theme(monkeypatch):
    monkeypatch.setenv("TERM", "xterm")
    monkeypatch.delenv("TMUX", raising=False)
    monkeypatch.delenv("STY", raising=False)
    monkeypatch.setattr(sys.stdin, "isatty", lambda: True)
    monkeypatch.setattr(sys.stdout, "isatty", lambda: True)
    monkeypatch.setattr(sys.stdin, "fileno", lambda: 0)
    monkeypatch.setattr(termios, "tcgetattr", lambda fd: [])
    monkeypatch.setattr(termios, "tcsetattr", lambda *a: None)
    monkeypatch.setattr(tty, "setcbreak", lambda *a: None)
    monkeypatch.setattr("select.select", lambda *a: ([], [], []))
    assert detect_terminal_background() is None
