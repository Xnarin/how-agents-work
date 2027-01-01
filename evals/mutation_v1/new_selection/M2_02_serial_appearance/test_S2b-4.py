import sys
import termios
from claude_swap.appearance import drain_stdin

def test_pipe_stdin_is_not_flushed(monkeypatch):
    calls = []
    monkeypatch.setattr(sys.stdin, "isatty", lambda: False)
    monkeypatch.setattr(sys.stdin, "fileno", lambda: 0)
    monkeypatch.setattr(termios, "tcflush", lambda *args: calls.append(args))
    drain_stdin()
    assert not calls
