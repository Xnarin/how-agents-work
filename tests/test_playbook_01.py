"""Executable regression tests for the Python reference pattern in Playbook 01.

Extracts the ```python code block directly from docs/playbooks/01-context-engineering.md
and verifies all three edge cases reported in code review:
  1. Single-line 20,000-char JSON log must shrink (never double to 40k+ chars).
  2. Overflow recovery with a single giant message must make measurable token progress.
  3. TimeoutError during normal summarization must gracefully fall back to deterministic drop.
"""
import pathlib
import re
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
PLAYBOOK_PATH = ROOT / "docs" / "playbooks" / "01-context-engineering.md"


def load_playbook_namespace():
    md = PLAYBOOK_PATH.read_text(encoding="utf-8")
    m = re.search(r"```python\s*\n(.*?)\n```", md, flags=re.S)
    assert m, "Python code block not found in 01-context-engineering.md"
    ns = {}
    exec(m.group(1), ns)
    return ns


def test_single_line_giant_log_shrinks():
    ns = load_playbook_namespace()
    Ctx = ns["Ctx"]
    with tempfile.TemporaryDirectory() as td:
        ctx = Ctx(input_limit=8000, floor_text="sys", store=pathlib.Path(td))
        huge_one_liner = '{"entry":"' + ("x" * 20000) + '"}'
        ctx.append("tool", huge_one_liner, call_id="log1", offload_at=1000, max_preview_chars=3000)
        stub = ctx.messages[-1]["content"]
        assert len(stub) < 3500, f"Stub should stay bounded (<3500), got {len(stub)}"
        assert (pathlib.Path(td) / "log1.log").read_text(encoding="utf-8") == huge_one_liner


def test_overflow_recovery_makes_progress_on_single_giant_message():
    ns = load_playbook_namespace()
    Ctx = ns["Ctx"]
    with tempfile.TemporaryDirectory() as td:
        ctx = Ctx(input_limit=4000, floor_text="sys", store=pathlib.Path(td))
        giant_user_msg = "A" * 20000
        ctx.append("user", giant_user_msg)
        before = ctx.total()
        msgs = ctx.prepare_turn(summarize=lambda _old: "never called", overflow=True)
        after = ctx.total()
        assert after < before, f"Overflow recovery must shrink tokens: {before} -> {after}"
        assert len(msgs) >= 1


def test_timeout_during_summarize_falls_back_deterministically():
    ns = load_playbook_namespace()
    Ctx = ns["Ctx"]
    with tempfile.TemporaryDirectory() as td:
        ctx = Ctx(input_limit=2000, floor_text="sys", store=pathlib.Path(td))
        for i in range(12):
            ctx.append("user", f"turn {i}: " + ("log-data " * 80))
        before = ctx.total()

        def flaky_summarize(_old):
            raise TimeoutError("LLM summary request timed out")

        msgs = ctx.prepare_turn(summarize=flaky_summarize, overflow=False)
        after = ctx.total()
        assert after < before, f"Fallback must shrink tokens: {before} -> {after}"
        assert any("[system_alert]" in m["content"] for m in msgs)


if __name__ == "__main__":
    test_single_line_giant_log_shrinks()
    test_overflow_recovery_makes_progress_on_single_giant_message()
    test_timeout_during_summarize_falls_back_deterministically()
    print("ALL 3 PLAYBOOK-01 REGRESSION TESTS PASSED")
