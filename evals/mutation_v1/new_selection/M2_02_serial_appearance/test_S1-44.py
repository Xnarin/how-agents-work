import sys
import termios
import tty
from claude_swap.appearance import detect_terminal_background

def test_oversized_reply_is_not_classified(monkeypatch):
    monkeypatch.setenv("TERM", "xterm")
    monkeypatch.delenv("TMUX", raising=False)
    monkeypatch.delenv("STY", raising=False)
    monkeypatch.setattr(sys.stdin, "isatty", lambda: True)
    monkeypatch.setattr(sys.stdout, "isatty", lambda: True)
    monkeypatch.setattr(sys.stdin, "fileno", lambda: 0)
    monkeypatch.setattr(termios, "tcgetattr", lambda fd: [])
    monkeypatch.setattr(termios, "tcsetattr", lambda *a: None)
    monkeypatch.setattr(tty, "setcbreak", lambda *a: None)
    monkeypatch.setattr("select.select", lambda *a: ([0], [], []))
    chunks = iter([b"x"*32]*8 + [b"\x1b]11;rgb:00/00/00\x07\x1b[?1;2c"])
    monkeypatch.setattr("os.read", lambda *a: next(chunks))
    assert detect_terminal_background() is None


