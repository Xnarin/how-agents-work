import json
from scripts.corruption_engine import main

def test_noop_document_preserves_original_text(tmp_path):
    src, dst = tmp_path/"src.jsonl", tmp_path/"dst.jsonl"
    text = "정부의 지원이 필요하다. "*30
    src.write_text(json.dumps({"id":"doc","text":text}), encoding="utf8")
    main(["--in",str(src),"--out",str(dst),"--noop-rate","1","--per-doc","1"])
    assert json.loads(dst.read_text(encoding="utf8"))["clean"] == text.strip()
