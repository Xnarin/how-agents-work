import json
from scripts.corruption_engine import main

def test_generated_record_is_counted(tmp_path):
    src, dst = tmp_path/"src.jsonl", tmp_path/"dst.jsonl"
    src.write_text(json.dumps({"id":"doc", "text":"시장보다 경쟁이 중요하다. "*30}), encoding="utf8")
    main(["--in", str(src), "--out", str(dst), "--noop-rate", "0", "--per-doc", "1", "--max-tags", "1"])
    assert json.loads(dst.read_text(encoding="utf8"))["id"] == "doc#0"

