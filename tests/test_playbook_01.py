"""Executable regression tests for the Python reference pattern in Playbook 01.

Extracts the ```python code block directly from docs/playbooks/01-context-engineering.md
and verifies all 7 production boundary cases:
  1. Single-line 20,000-char JSON log shrinks (never doubles to 40k+ chars).
  2. Overflow recovery with a single giant message makes measurable token progress.
  3. TimeoutError during normal summarization gracefully falls back to deterministic drop.
  4. Forced overflow=True on a single already-offloaded message shrinks without crashing.
  5. Tight floor_text leaving minimal room still respects input_limit after compaction.
  6. Oversized summary returned by summarize() falls back so total() stays <= input_limit.
  7. Appending without call_id after compaction never overwrites previously offloaded files.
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
        assert len(stub) <= 3000, f"Stub should stay bounded (<=3000), got {len(stub)}"
        saved_files = list(pathlib.Path(td).rglob("log1_*.log"))
        assert len(saved_files) == 1
        assert saved_files[0].read_text(encoding="utf-8") == huge_one_liner


def test_overflow_recovery_makes_progress_on_single_giant_message():
    ns = load_playbook_namespace()
    Ctx = ns["Ctx"]
    with tempfile.TemporaryDirectory() as td:
        ctx = Ctx(input_limit=4000, floor_text="sys", store=pathlib.Path(td))
        ctx.append("user", "A" * 20000)
        before = ctx.total()
        msgs = ctx.prepare_turn(summarize=lambda _old: "never called", overflow=True)
        after = ctx.total()
        assert after < before and after <= ctx.input_limit, f"Expected progress & <= limit: {before} -> {after}"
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
        assert after < before and after <= ctx.input_limit
        assert any("[system_alert]" in m["content"] for m in msgs)


def test_forced_overflow_on_single_already_offloaded_message():
    ns = load_playbook_namespace()
    Ctx = ns["Ctx"]
    with tempfile.TemporaryDirectory() as td:
        ctx = Ctx(input_limit=8000, floor_text="sys", store=pathlib.Path(td))
        ctx.append("tool", "B" * 20000, call_id="once", offload_at=1000, max_preview_chars=3000)
        assert len(ctx.messages) == 1
        before = ctx.total()
        ctx.prepare_turn(summarize=lambda _old: "never", overflow=True)
        after = ctx.total()
        assert after < before and after <= ctx.input_limit, f"Forced overflow must shrink: {before} -> {after}"


def test_tight_floor_still_enforces_input_limit():
    ns = load_playbook_namespace()
    Ctx = ns["Ctx"]
    with tempfile.TemporaryDirectory() as td:
        # floor_text occupies ~1725 of 2000 tokens
        ctx = Ctx(input_limit=2000, floor_text="F" * 6000, store=pathlib.Path(td))
        for i in range(5):
            ctx.append("user", f"msg-{i} " + ("payload " * 60))
        ctx.prepare_turn(summarize=lambda _old: "short summary", overflow=False)
        assert ctx.total() <= ctx.input_limit, f"Exceeded input_limit: {ctx.total()} > {ctx.input_limit}"


def test_oversized_summary_falls_back_to_stay_under_limit():
    ns = load_playbook_namespace()
    Ctx = ns["Ctx"]
    with tempfile.TemporaryDirectory() as td:
        ctx = Ctx(input_limit=2000, floor_text="sys", store=pathlib.Path(td))
        for i in range(10):
            ctx.append("user", f"turn {i}: " + ("word " * 120))
        # Summary itself is larger than the entire input limit
        ctx.prepare_turn(summarize=lambda _old: "S" * 8000, overflow=False)
        assert ctx.total() <= ctx.input_limit, f"Oversized summary leaked past limit: {ctx.total()} > {ctx.input_limit}"


def test_no_artifact_overwrite_without_call_id_after_compaction():
    ns = load_playbook_namespace()
    Ctx = ns["Ctx"]
    with tempfile.TemporaryDirectory() as td:
        ctx = Ctx(input_limit=3000, floor_text="sys", store=pathlib.Path(td))
        first_payload = "FIRST_PAYLOAD_" + ("1" * 10000)
        second_payload = "SECOND_PAYLOAD_" + ("2" * 10000)
        ctx.append("tool", first_payload, offload_at=500, max_preview_chars=400)
        for i in range(8):
            ctx.append("user", f"u{i}: " + ("text " * 100))
        ctx.prepare_turn(summarize=lambda _old: "compact summary", overflow=False)
        ctx.append("tool", second_payload, offload_at=500, max_preview_chars=400)

        log_files = sorted(pathlib.Path(td).rglob("tool_*.log"))
        assert len(log_files) == 2, f"Expected 2 distinct artifact files, got {log_files}"
        contents = {p.read_text(encoding="utf-8") for p in log_files}
        assert first_payload in contents and second_payload in contents, "Previous offloaded artifact was overwritten!"


def test_forced_overflow_on_16k_window_single_offloaded_message():
    ns = load_playbook_namespace()
    Ctx = ns["Ctx"]
    with tempfile.TemporaryDirectory() as td:
        ctx = Ctx(input_limit=16000, floor_text="sys", store=pathlib.Path(td))
        ctx.append("tool", "C" * 20000, call_id="wide", offload_at=1000, max_preview_chars=3000)
        assert len(ctx.messages) == 1
        before = ctx.total()
        ctx.prepare_turn(summarize=lambda _old: "never", overflow=True)
        after = ctx.total()
        assert after < before and after <= ctx.input_limit, f"16k forced overflow must shrink: {before} -> {after}"


def test_new_ctx_instance_in_same_dir_does_not_overwrite_artifacts():
    ns = load_playbook_namespace()
    Ctx = ns["Ctx"]
    with tempfile.TemporaryDirectory() as td:
        store = pathlib.Path(td)
        ctx1 = Ctx(input_limit=4000, floor_text="sys", store=store)
        ctx1.append("tool", "SESSION1_" + ("x" * 10000), offload_at=500, max_preview_chars=400)
        ctx2 = Ctx(input_limit=4000, floor_text="sys", store=store)
        ctx2.append("tool", "SESSION2_" + ("y" * 10000), offload_at=500, max_preview_chars=400)
        log_files = sorted(store.rglob("tool_*.log"))
        assert len(log_files) == 2, f"Expected 2 distinct session artifacts, got {log_files}"
        contents = {p.read_text(encoding="utf-8") for p in log_files}
        assert any(c.startswith("SESSION1_") for c in contents)
        assert any(c.startswith("SESSION2_") for c in contents)
        # Both sessions must also have isolated transcript.jsonl files
        transcripts = sorted(store.rglob("transcript.jsonl"))
        assert len(transcripts) == 2, f"Expected 2 isolated transcripts, got {transcripts}"
        assert transcripts[0].parent != transcripts[1].parent


def test_forced_overflow_on_multi_message_16k_window():
    ns = load_playbook_namespace()
    Ctx = ns["Ctx"]
    with tempfile.TemporaryDirectory() as td:
        ctx = Ctx(input_limit=16000, floor_text="prompt", store=pathlib.Path(td))
        ctx.append("user", "Please analyze this log.")
        ctx.append("tool", "x" * 20000, "test")
        before = ctx.total()
        ctx.prepare_turn(summarize=lambda _old: "summary", overflow=True)
        after = ctx.total()
        assert after < before and after <= ctx.input_limit, f"Multi-msg 16k overflow must shrink: {before} -> {after}"


def test_irreducible_minimal_stub_raises_clear_reason():
    ns = load_playbook_namespace()
    Ctx = ns["Ctx"]
    with tempfile.TemporaryDirectory() as td:
        ctx = Ctx(input_limit=16000, floor_text="prompt", store=pathlib.Path(td))
        ctx.append("user", "hi")
        try:
            ctx.prepare_turn(summarize=lambda _old: "summary", overflow=True)
            assert False, "Expected RuntimeError for irreducible tiny single message"
        except RuntimeError as exc:
            assert "irreducible" in str(exc).lower()


if __name__ == "__main__":
    test_single_line_giant_log_shrinks()
    test_overflow_recovery_makes_progress_on_single_giant_message()
    test_timeout_during_summarize_falls_back_deterministically()
    test_forced_overflow_on_single_already_offloaded_message()
    test_tight_floor_still_enforces_input_limit()
    test_oversized_summary_falls_back_to_stay_under_limit()
    test_no_artifact_overwrite_without_call_id_after_compaction()
    test_forced_overflow_on_16k_window_single_offloaded_message()
    test_new_ctx_instance_in_same_dir_does_not_overwrite_artifacts()
    test_forced_overflow_on_multi_message_16k_window()
    test_irreducible_minimal_stub_raises_clear_reason()
    print("ALL 11 PLAYBOOK-01 BOUNDARY REGRESSION TESTS PASSED")
