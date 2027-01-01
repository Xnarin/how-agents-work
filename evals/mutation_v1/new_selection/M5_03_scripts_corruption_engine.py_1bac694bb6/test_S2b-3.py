from scripts.corruption_engine import main

def test_empty_rows_are_ignored(tmp_path):
    src, dst = tmp_path/"src.jsonl", tmp_path/"dst.jsonl"
    src.write_text("  \n", encoding="utf8")
    assert main(["--in", str(src), "--out", str(dst)]) == 0
    assert dst.read_bytes() == b""
