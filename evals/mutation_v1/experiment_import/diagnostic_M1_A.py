"""Regression tests for tools/arxiv_fetch.py — covering gaps in test_arxiv_fetch.py.

Focuses on:
- _normalize_id / _looks_like_arxiv_id / _api_url (pure functions, no network)
- _validate_pdf (size and header checks)
- _arxiv_user_agent (direct call)
- _parse_entry (field extraction, multi-category, date truncation)
- download() cache-hit (skipped=True) and small-file rejection
- main() CLI aliases and argument routing
- search() pagination (start parameter)
"""

from __future__ import annotations

import tools.arxiv_fetch as mod
import json
import sys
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

_ATOM_NS = "http://www.w3.org/2005/Atom"

_VALID_XML = b"""<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/2301.07041v1</id>
    <title>Sample  Title\nWith Newline</title>
    <summary>Abstract line one.\nLine two.</summary>
    <published>2023-01-17T10:00:00Z</published>
    <updated>2023-02-01T08:00:00Z</updated>
    <author><name>Alice</name></author>
    <author><name>Bob</name></author>
    <category term="cs.LG"/>
    <category term="stat.ML"/>
  </entry>
</feed>"""

_FAKE_PDF = b"%PDF-1.4\n" + b"x" * 20_000  # > _MIN_PDF_BYTES (10 240)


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


# ---------------------------------------------------------------------------
# 1. _normalize_id — pure function
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("raw,expected", [
    ("  2301.07041  ", "2301.07041"),           # whitespace stripped
    ("id:2301.07041", "2301.07041"),            # id: prefix removed
    ("https://arxiv.org/abs/2301.07041v2", "2301.07041v2"),  # abs URL strips to ID+version
    ("http://arxiv.org/abs/cs/0601001", "cs/0601001"),        # legacy abs URL
])
def test_normalize_id(raw, expected):
    mod = load_module()
    assert mod._normalize_id(raw) == expected


# ---------------------------------------------------------------------------
# 2. _looks_like_arxiv_id — pure function
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("value,expected", [
    ("2301.07041", True),          # new-style 5-digit
    ("2301.0704", True),           # new-style 4-digit
    ("2301.07041v2", True),        # new-style with version
    ("cs/0601001", True),          # old-style
    ("hep-th/9901001v1", True),    # old-style with version
    ("attention mechanism", False),  # free-text query
    ("id:2301.07041", False),      # id: prefix not stripped here
    ("", False),                   # empty string
    ("12345", False),              # too short
])
def test_looks_like_arxiv_id(value, expected):
    mod = load_module()
    assert mod._looks_like_arxiv_id(value) == expected


# ---------------------------------------------------------------------------
# 3. _api_url — URL construction
# ---------------------------------------------------------------------------

def test_api_url_for_id_uses_id_list():
    mod = load_module()
    url = mod._api_url("2301.07041", max_results=5, start=0)
    params = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
    assert params == {"id_list": ["2301.07041"]}
    # search_query / start / max_results must NOT appear for ID lookups
    assert "search_query" not in params


def test_api_url_for_text_query_uses_search_query():
    mod = load_module()
    url = mod._api_url("attention mechanism", max_results=7, start=3)
    params = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
    assert params["search_query"] == ["attention mechanism"]
    assert params["max_results"] == ["7"]
    assert params["start"] == ["3"]
    assert "id_list" not in params


def test_api_url_for_id_prefix_query_uses_id_list():
    mod = load_module()
    url = mod._api_url("id:2301.07041v1", max_results=1, start=0)
    params = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
    assert params == {"id_list": ["2301.07041v1"]}


# ---------------------------------------------------------------------------
# 4. _validate_pdf — size and header checks
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("data,exc_match", [
    (b"%PDF-1.4\n" + b"x" * 20_000, None),          # valid — no exception
    (b"%PDF-1.4\n" + b"x" * 100, "bytes"),           # too small
    (b"<!doctype html>" + b"x" * 20_000, "PDF header"),  # no PDF magic
])
def test_validate_pdf(data, exc_match):
    mod = load_module()
    if exc_match is None:
        mod._validate_pdf(len(data), data)  # must not raise
    else:
        with pytest.raises(ValueError, match=exc_match):
            mod._validate_pdf(len(data), data)


# ---------------------------------------------------------------------------
# 5. _arxiv_user_agent — direct call
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("email,check_present,check_absent", [
    (None, "arxiv-skill/", "mailto:"),
    ("test@example.com", "mailto:test@example.com", None),
])
def test_arxiv_user_agent(monkeypatch, email, check_present, check_absent):
    mod = load_module()
    if email is None:
        monkeypatch.delenv("ARIS_VERIFY_EMAIL", raising=False)
    else:
        monkeypatch.setenv("ARIS_VERIFY_EMAIL", email)
    ua = mod._arxiv_user_agent()
    assert check_present in ua
    if check_absent:
        assert check_absent not in ua


# ---------------------------------------------------------------------------
# 6. _parse_entry — field extraction, multi-category, date truncation
# ---------------------------------------------------------------------------

def test_parse_entry_fields_and_date_truncation():
    import xml.etree.ElementTree as ET
    mod = load_module()
    root = ET.fromstring(_VALID_XML)
    ns = _ATOM_NS
    entry = root.find(f"{{{ns}}}entry")
    result = mod._parse_entry(entry)  # unpinned → strips version
    assert result["id"] == "2301.07041"
    assert result["title"] == "Sample  Title With Newline"   # newline → space
    assert "Line two." in result["abstract"]
    assert "\n" not in result["abstract"]
    assert result["published"] == "2023-01-17"   # truncated to 10 chars
    assert result["updated"] == "2023-02-01"
    assert result["authors"] == ["Alice", "Bob"]
    assert set(result["categories"]) == {"cs.LG", "stat.ML"}
    assert result["pdf_url"] == "https://arxiv.org/pdf/2301.07041.pdf"
    assert result["abs_url"] == "https://arxiv.org/abs/2301.07041"


def test_parse_entry_pinned_preserves_version():
    import xml.etree.ElementTree as ET
    mod = load_module()
    root = ET.fromstring(_VALID_XML)
    ns = _ATOM_NS
    entry = root.find(f"{{{ns}}}entry")
    result = mod._parse_entry(entry, pinned_id="2301.07041v1")
    assert result["id"] == "2301.07041v1"
    assert result["pdf_url"].endswith("/2301.07041v1.pdf")


# ---------------------------------------------------------------------------
# 7. download() — cache hit returns skipped=True
# ---------------------------------------------------------------------------

def test_download_cache_hit_returns_skipped(tmp_path):
    mod = load_module()
    cached = tmp_path / "2301.07041.pdf"
    cached.write_bytes(_FAKE_PDF)

    result = mod.download("2301.07041", output_dir=str(tmp_path))

    assert result["skipped"] is True
    assert result["id"] == "2301.07041"
    assert Path(result["path"]) == cached
    assert result["size_kb"] == len(_FAKE_PDF) // 1024


def test_download_small_file_raises_value_error(monkeypatch, tmp_path):
    mod = load_module()
    tiny = b"%PDF-1.4\n" + b"x" * 100  # < _MIN_PDF_BYTES
    _patch_urlopen(monkeypatch, mod, [tiny])

    with pytest.raises(ValueError, match="bytes"):
        mod.download("2301.07041", output_dir=str(tmp_path))

    # File must NOT be written when validation fails
    assert not (tmp_path / "2301.07041.pdf").exists()


# ---------------------------------------------------------------------------
# 8. search() pagination — start parameter forwarded in URL
# ---------------------------------------------------------------------------

def test_search_pagination_start_forwarded(monkeypatch):
    mod = load_module()
    seen = {"url": None}
    original_fetch = mod._fetch_atom

    def fake_fetch(url):
        seen["url"] = url
        return original_fetch.__wrapped__(url) if hasattr(original_fetch, "__wrapped__") else None

    import xml.etree.ElementTree as ET
    monkeypatch.setattr(mod, "_fetch_atom", lambda url: (seen.__setitem__("url", url) or ET.fromstring(_VALID_XML)))

    mod.search("attention mechanism", max_results=5, start=20)

    params = urllib.parse.parse_qs(urllib.parse.urlsplit(seen["url"]).query)
    assert params["start"] == ["20"]
    assert params["max_results"] == ["5"]


# ---------------------------------------------------------------------------
# 9. main() — CLI routing: search aliases and download command
# ---------------------------------------------------------------------------

def test_main_search_command_prints_json(monkeypatch, capsys):
    mod = load_module()
    _patch_urlopen(monkeypatch, mod, [_VALID_XML])

    rc = mod.main(["search", "2301.07041", "--max", "1"])

    assert rc == 0
    out = capsys.readouterr().out
    data = json.loads(out)
    assert isinstance(data, list)
    assert data[0]["title"] == "Sample  Title With Newline"


@pytest.mark.parametrize("alias", ["get", "fetch"])
def test_main_search_aliases_work(monkeypatch, capsys, alias):
    mod = load_module()
    _patch_urlopen(monkeypatch, mod, [_VALID_XML])

    rc = mod.main([alias, "2301.07041", "--max", "1"])

    assert rc == 0
    out = capsys.readouterr().out
    data = json.loads(out)
    assert len(data) == 1


def test_main_download_command_skipped_message(monkeypatch, tmp_path, capsys):
    mod = load_module()
    # Pre-populate cache so download is skipped
    cached = tmp_path / "2301.07041.pdf"
    cached.write_bytes(_FAKE_PDF)

    rc = mod.main(["download", "2301.07041", "--dir", str(tmp_path)])

    assert rc == 0
    out = capsys.readouterr().out
    data = json.loads(out)
    assert data["skipped"] is True
    assert "already exists" in data["message"]
