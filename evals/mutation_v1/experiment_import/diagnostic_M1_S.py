"""Regression tests for tools/arxiv_fetch.py — covering gaps in test_arxiv_fetch.py.

Focuses on:
- _normalize_id / _looks_like_arxiv_id boundary cases
- _api_url URL structure (ID lookup vs. free-text search, pagination)
- _validate_pdf exact size boundary and header detection
- download() cached-hit path, small-file rejection, URLError retry/exhaustion,
  old-style ID path encoding
- search() empty feed, multi-entry feed, date/category field extraction
- main() CLI aliases and JSON output
"""

from __future__ import annotations

import tools.arxiv_fetch as mod
import json
import urllib.error
import urllib.parse
from io import BytesIO
from pathlib import Path

import pytest



def load_module():
    return mod


# ---------------------------------------------------------------------------
# Helpers shared across tests
# ---------------------------------------------------------------------------

_FAKE_PDF = b"%PDF-1.4\n" + b"x" * 20_000  # well above _MIN_PDF_BYTES (10 240)

_EMPTY_FEED = b"""<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"/>"""

_MULTI_ENTRY_FEED = b"""<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/2301.07041v2</id>
    <title>  First Paper\n  Title  </title>
    <summary>Abstract one.</summary>
    <published>2023-01-17T10:00:00Z</published>
    <updated>2023-02-01T08:00:00Z</updated>
    <author><name>Alice</name></author>
    <category term="cs.LG"/>
    <category term="stat.ML"/>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2302.00001v1</id>
    <title>Second Paper</title>
    <summary>Abstract two.</summary>
    <published>2023-02-01T00:00:00Z</published>
    <updated>2023-02-01T00:00:00Z</updated>
    <author><name>Bob</name></author>
    <author><name>Carol</name></author>
    <category term="cs.CV"/>
  </entry>
</feed>"""


class FakeResponse:
    def __init__(self, body: bytes):
        self._body = body

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False


def _patch_urlopen(monkeypatch, mod, responses):
    queue = list(responses)
    calls = {"n": 0}

    def fake_urlopen(req, timeout=None):
        calls["n"] += 1
        item = queue.pop(0)
        if isinstance(item, Exception):
            raise item
        return FakeResponse(item)

    monkeypatch.setattr(mod.urllib.request, "urlopen", fake_urlopen)
    monkeypatch.setattr(mod.time, "sleep", lambda _s: None)
    return calls


def _http_error(code: int) -> urllib.error.HTTPError:
    return urllib.error.HTTPError(
        url="http://example/", code=code, msg="Error", hdrs=None, fp=BytesIO(b"")
    )


# ---------------------------------------------------------------------------
# _normalize_id — URL forms, id: prefix, whitespace, old-style IDs
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("raw,expected", [
    ("2301.07041",                    "2301.07041"),
    ("  2301.07041  ",               "2301.07041"),
    ("id:2301.07041",                "2301.07041"),
    ("https://arxiv.org/abs/2301.07041", "2301.07041"),
    ("https://arxiv.org/abs/2301.07041v3", "2301.07041v3"),
    ("cs/0601001",                   "cs/0601001"),
    ("id:cs/0601001",                "cs/0601001"),
])
def test_normalize_id(raw, expected):
    mod = load_module()
    assert mod._normalize_id(raw) == expected


# ---------------------------------------------------------------------------
# _looks_like_arxiv_id — new-style (4 and 5 digit), old-style, negatives
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("value,expected", [
    ("2301.07041",       True),   # new-style 5-digit
    ("2301.0704",        True),   # new-style 4-digit
    ("2301.07041v3",     True),   # new-style with version
    ("cs/0601001",       True),   # old-style
    ("cs.LG/0601001",   True),   # old-style with dot
    ("cs/0601001v2",     True),   # old-style with version
    ("attention models", False),  # free-text query
    ("",                 False),  # empty string
    ("2301",             False),  # too short
    ("id:2301.07041",    False),  # has id: prefix — not a bare ID
])
def test_looks_like_arxiv_id(value, expected):
    mod = load_module()
    assert mod._looks_like_arxiv_id(value) == expected


# ---------------------------------------------------------------------------
# _api_url — ID lookup vs. free-text search, pagination params
# ---------------------------------------------------------------------------

def test_api_url_id_lookup_uses_id_list():
    mod = load_module()
    url = mod._api_url("2301.07041", max_results=5, start=0)
    params = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
    assert params == {"id_list": ["2301.07041"]}


def test_api_url_free_text_search_includes_pagination():
    mod = load_module()
    url = mod._api_url("attention mechanism", max_results=7, start=3)
    params = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
    assert params["search_query"] == ["attention mechanism"]
    assert params["max_results"] == ["7"]
    assert params["start"] == ["3"]
    assert params["sortBy"] == ["relevance"]
    assert "id_list" not in params


def test_api_url_id_prefix_query_uses_id_list():
    mod = load_module()
    url = mod._api_url("id:2301.07041", max_results=1, start=0)
    params = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
    assert params == {"id_list": ["2301.07041"]}


# ---------------------------------------------------------------------------
# _validate_pdf — exact size boundary and header detection
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("offset,should_raise,match", [
    (0,  False, None),           # exactly _MIN_PDF_BYTES — must pass
    (-1, True,  "bytes"),        # one byte below — must fail
])
def test_validate_pdf_size_boundary(offset, should_raise, match):
    mod = load_module()
    min_b = mod._MIN_PDF_BYTES
    # Build a payload of exactly (min_b + offset) bytes with a valid PDF header
    header = b"%PDF-1.4"
    data = header + b"x" * (min_b + offset - len(header))
    assert len(data) == min_b + offset
    if should_raise:
        with pytest.raises(ValueError, match=match):
            mod._validate_pdf(len(data), data)
    else:
        mod._validate_pdf(len(data), data)  # must not raise


def test_validate_pdf_rejects_missing_pdf_header():
    mod = load_module()
    data = b"<!doctype html>" + b"x" * 20_000
    with pytest.raises(ValueError, match="no PDF header"):
        mod._validate_pdf(len(data), data)


# ---------------------------------------------------------------------------
# download() — cached valid PDF returns skipped=True; small file rejection;
#              URLError retry then success; URLError exhaustion; old-style ID
# ---------------------------------------------------------------------------

def test_download_cached_valid_pdf_returns_skipped(tmp_path):
    mod = load_module()
    cached = tmp_path / "2301.07041.pdf"
    cached.write_bytes(_FAKE_PDF)

    result = mod.download("2301.07041", output_dir=str(tmp_path))

    assert result["skipped"] is True
    assert result["id"] == "2301.07041"
    assert Path(result["path"]) == cached


def test_download_rejects_small_file(monkeypatch, tmp_path):
    mod = load_module()
    tiny = b"%PDF-1.4\n" + b"x" * 100  # well below _MIN_PDF_BYTES
    _patch_urlopen(monkeypatch, mod, [tiny])

    with pytest.raises(ValueError, match="bytes"):
        mod.download("2301.07041", output_dir=str(tmp_path))

    # File must NOT be written for a rejected download
    assert not (tmp_path / "2301.07041.pdf").exists()


@pytest.mark.parametrize("responses,expect_calls,raises", [
    ([urllib.error.URLError("conn refused"), _FAKE_PDF], 2, False),
    ([urllib.error.URLError("err")] * 3,                 3, True),
])
def test_download_urlerror_retry_behavior(monkeypatch, tmp_path, responses, expect_calls, raises):
    mod = load_module()
    calls = _patch_urlopen(monkeypatch, mod, responses)

    if raises:
        with pytest.raises(RuntimeError, match="Failed to download"):
            mod.download("2301.07041", output_dir=str(tmp_path))
    else:
        result = mod.download("2301.07041", output_dir=str(tmp_path))
        assert result["skipped"] is False
        assert Path(result["path"]).exists()

    assert calls["n"] == expect_calls


def test_download_old_style_id_encodes_slash_in_filename(monkeypatch, tmp_path):
    mod = load_module()
    _patch_urlopen(monkeypatch, mod, [_FAKE_PDF])

    result = mod.download("cs/0601001", output_dir=str(tmp_path))

    assert result["id"] == "cs/0601001"
    assert Path(result["path"]).name == "cs_0601001.pdf"
    assert Path(result["path"]).exists()


# ---------------------------------------------------------------------------
# search() — empty feed, multi-entry feed, field extraction
# ---------------------------------------------------------------------------

def test_search_empty_feed_returns_empty_list(monkeypatch):
    mod = load_module()
    _patch_urlopen(monkeypatch, mod, [_EMPTY_FEED])

    results = mod.search("nonexistent query xyz", max_results=5)

    assert results == []


def test_search_multi_entry_feed_field_extraction(monkeypatch):
    mod = load_module()
    _patch_urlopen(monkeypatch, mod, [_MULTI_ENTRY_FEED])

    results = mod.search("attention mechanism", max_results=2)

    assert len(results) == 2

    r0 = results[0]
    # Title whitespace/newlines collapsed
    assert r0["title"] == "First Paper   Title"
    assert r0["authors"] == ["Alice"]
    assert r0["categories"] == ["cs.LG", "stat.ML"]
    # Dates truncated to 10 chars (YYYY-MM-DD)
    assert r0["published"] == "2023-01-17"
    assert r0["updated"] == "2023-02-01"
    # Unpinned search strips version suffix from ID
    assert r0["id"] == "2301.07041"
    assert r0["pdf_url"] == "https://arxiv.org/pdf/2301.07041.pdf"
    assert r0["abs_url"] == "https://arxiv.org/abs/2301.07041"

    r1 = results[1]
    assert r1["authors"] == ["Bob", "Carol"]
    assert r1["categories"] == ["cs.CV"]
    assert r1["id"] == "2302.00001"


# ---------------------------------------------------------------------------
# main() — CLI aliases (get/fetch) and JSON output
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("cmd", ["get", "fetch"])
def test_main_search_aliases_return_json(monkeypatch, capsys, cmd):
    mod = load_module()
    _patch_urlopen(monkeypatch, mod, [_MULTI_ENTRY_FEED])

    rc = mod.main([cmd, "attention mechanism", "--max", "2"])

    assert rc == 0
    out = capsys.readouterr().out
    data = json.loads(out)
    assert isinstance(data, list)
    assert len(data) == 2
    assert data[0]["title"] == "First Paper   Title"


def test_main_download_cached_prints_skipped_message(monkeypatch, tmp_path, capsys):
    mod = load_module()
    cached = tmp_path / "2301.07041.pdf"
    cached.write_bytes(_FAKE_PDF)
    monkeypatch.setattr(mod.time, "sleep", lambda _s: None)

    rc = mod.main(["download", "2301.07041", "--dir", str(tmp_path)])

    assert rc == 0
    out = capsys.readouterr().out
    data = json.loads(out)
    assert data["skipped"] is True
    assert "already exists" in data["message"]
