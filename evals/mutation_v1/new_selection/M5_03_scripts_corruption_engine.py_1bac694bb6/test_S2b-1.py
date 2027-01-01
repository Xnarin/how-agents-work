import json
from scripts.corruption_engine import main

def test_untagged_doc_is_private(tmp_path):
    src, dst = tmp_path/"src.jsonl", tmp_path/"dst.jsonl"
    src.write_text(json.dumps({"id":"doc", "text":"시장보다 경쟁이 중요하다. "*30}), encoding="utf8")
    main(["--in", str(src), "--out", str(dst), "--noop-rate", "0", "--per-doc", "1"])
    assert json.loads(dst.read_text(encoding="utf8"))["license_track"] == "private"
