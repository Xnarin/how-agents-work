import sys
import termios
from claude_swap.appearance import drain_stdin

def test_tty_stdin_is_flushed(monkeypatch):
    calls = []
    monkeypatch.setattr(sys.stdin, "isatty", lambda: True)
    monkeypatch.setattr(sys.stdin, "fileno", lambda: 0)
    monkeypatch.setattr(termios, "tcflush", lambda *args: calls.append(args))
    drain_stdin()
    assert calls == [(0, termios.TCIFLUSH)]
