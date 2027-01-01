"""Regression tests for tools/arxiv_fetch.py — covering gaps in the existing suite.

Focuses on:
- _normalize_id / _looks_like_arxiv_id / _api_url helpers
- _validate_pdf edge cases
- _arxiv_user_agent with whitespace-only email
- _parse_entry field normalization (multiline title/abstract, date truncation, empty categories)
- download() cache-hit path (skipped=True, size_kb, nested dir creation)
- search() start-offset pagination URL parameter
- main() alias commands (get/fetch) and return code
"""

from __future__ import annotations

import tools.arxiv_fetch as mod
import json
import urllib.parse
from io import BytesIO
from pathlib import Path

import pytest
import urllib.error


_ATOM_NS = "http://www.w3.org/2005/Atom"
_FAKE_PDF = b"%PDF-1.4\n" + b"x" * 20_000  # > _MIN_PDF_BYTES (10 240)


def load_module():
    return mod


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
    seen = {"requests": [], "n": 0}

    def fake_urlopen(req, timeout=None):
        seen["n"] += 1
        seen["requests"].append(req)
        item = queue.pop(0)
        if isinstance(item, Exception):
            raise item
        return FakeResponse(item)

    monkeypatch.setattr(mod.urllib.request, "urlopen", fake_urlopen)
    monkeypatch.setattr(mod.time, "sleep", lambda _s: None)
    return seen


def _make_feed(entry_xml: str) -> bytes:
    return (
        b'<?xml version="1.0" encoding="UTF-8"?>'
        b'<feed xmlns="http://www.w3.org/2005/Atom">'
        + entry_xml.encode()
        + b"</feed>"
    )


def _make_entry(
    arxiv_id: str = "http://arxiv.org/abs/2301.07041v1",
    title: str = "A Title",
    summary: str = "An abstract.",
    published: str = "2023-01-17T00:00:00Z",
    updated: str = "2023-01-17T00:00:00Z",
    authors: list[str] | None = None,
    categories: list[str] | None = None,
) -> str:
    authors = authors or ["Author One"]
    cats = "".join(f'<category term="{c}"/>' for c in (categories or []))
    auth_xml = "".join(f"<author><name>{a}</name></author>" for a in authors)
    return (
        f"<entry>"
        f"<id>{arxiv_id}</id>"
        f"<title>{title}</title>"
        f"<summary>{summary}</summary>"
        f"<published>{published}</published>"
        f"<updated>{updated}</updated>"
        f"{auth_xml}{cats}"
        f"</entry>"
    )


# ---------------------------------------------------------------------------
# 1. _normalize_id — URL, id: prefix, whitespace
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("raw,expected", [
    ("https://arxiv.org/abs/2301.07041", "2301.07041"),
    ("https://arxiv.org/abs/2301.07041v3", "2301.07041v3"),
    ("id:2301.07041", "2301.07041"),
    ("  2301.07041  ", "2301.07041"),
])
def test_normalize_id(raw, expected):
    mod = load_module()
    assert mod._normalize_id(raw) == expected


# ---------------------------------------------------------------------------
# 2. _looks_like_arxiv_id — new-style, old-style, invalid
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("arxiv_id,expected", [
    ("2301.07041", True),
    ("2301.07041v2", True),
    ("cs/0601001", True),
    ("cs/0601001v3", True),
    ("attention mechanism", False),
    ("", False),
    ("id:2301.07041", False),   # prefix not stripped — caller must normalize first
])
def test_looks_like_arxiv_id(arxiv_id, expected):
    mod = load_module()
    assert mod._looks_like_arxiv_id(arxiv_id) is expected


# ---------------------------------------------------------------------------
# 3. _api_url — keyword vs ID routing; start offset
# ---------------------------------------------------------------------------

def test_api_url_keyword_query_params(monkeypatch):
    mod = load_module()
    url = mod._api_url("attention mechanism", max_results=5, start=2)
    params = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
    assert params["search_query"] == ["attention mechanism"]
    assert params["max_results"] == ["5"]
    assert params["start"] == ["2"]
    assert "id_list" not in params


def test_api_url_arxiv_id_uses_id_list(monkeypatch):
    mod = load_module()
    url = mod._api_url("id:2301.07041v2", max_results=1, start=0)
    params = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
    assert params == {"id_list": ["2301.07041v2"]}


# ---------------------------------------------------------------------------
# 4. _validate_pdf — too small, no PDF header, valid
# ---------------------------------------------------------------------------

def test_validate_pdf_rejects_too_small():
    mod = load_module()
    with pytest.raises(ValueError, match="bytes"):
        mod._validate_pdf(100, b"%PDF-1.4 small")


def test_validate_pdf_rejects_missing_header():
    mod = load_module()
    with pytest.raises(ValueError, match="no PDF header"):
        mod._validate_pdf(20_000, b"<!doctype html>" + b"x" * 20_000)


def test_validate_pdf_accepts_valid():
    mod = load_module()
    mod._validate_pdf(20_000, b"%PDF-1.4\n" + b"x" * 20_000)  # must not raise


# ---------------------------------------------------------------------------
# 5. _arxiv_user_agent — whitespace-only email treated as absent
# ---------------------------------------------------------------------------

def test_user_agent_whitespace_only_email_omits_mailto(monkeypatch):
    mod = load_module()
    monkeypatch.setenv("ARIS_VERIFY_EMAIL", "   ")
    ua = mod._arxiv_user_agent()
    assert "mailto:" not in ua
    assert ua.startswith("arxiv-skill/")


# ---------------------------------------------------------------------------
# 6. _parse_entry — multiline normalization, date truncation, empty categories
# ---------------------------------------------------------------------------

def test_parse_entry_normalizes_multiline_fields_and_dates():
    import xml.etree.ElementTree as ET
    mod = load_module()
    feed_xml = _make_feed(
        _make_entry(
            title="Line one\nLine two",
            summary="Abstract\nspanning lines.",
            published="2023-01-17T12:34:56Z",
            updated="2023-06-30T00:00:00Z",
            categories=[],
        )
    )
    root = ET.fromstring(feed_xml)
    entry = root.find(f"{{{_ATOM_NS}}}entry")
    result = mod._parse_entry(entry)
    assert result["title"] == "Line one Line two"
    assert result["abstract"] == "Abstract spanning lines."
    assert result["published"] == "2023-01-17"
    assert result["updated"] == "2023-06-30"
    assert result["categories"] == []


def test_parse_entry_pdf_abs_urls_strip_version_when_unpinned():
    import xml.etree.ElementTree as ET
    mod = load_module()
    feed_xml = _make_feed(_make_entry(arxiv_id="http://arxiv.org/abs/2301.07041v1"))
    root = ET.fromstring(feed_xml)
    entry = root.find(f"{{{_ATOM_NS}}}entry")
    result = mod._parse_entry(entry)
    assert result["pdf_url"] == "https://arxiv.org/pdf/2301.07041.pdf"
    assert result["abs_url"] == "https://arxiv.org/abs/2301.07041"


# ---------------------------------------------------------------------------
# 7. download() — cache-hit, size_kb, nested dir creation
# ---------------------------------------------------------------------------

def test_download_cache_hit_returns_skipped_true(tmp_path):
    mod = load_module()
    cached = tmp_path / "2301.07041.pdf"
    cached.write_bytes(_FAKE_PDF)
    result = mod.download("2301.07041", output_dir=str(tmp_path))
    assert result["skipped"] is True
    assert result["id"] == "2301.07041"
    assert result["path"] == str(cached)
    assert result["size_kb"] == len(_FAKE_PDF) // 1024


def test_download_creates_nested_output_dir(monkeypatch, tmp_path):
    mod = load_module()
    nested = tmp_path / "a" / "b" / "c"
    _patch_urlopen(monkeypatch, mod, [_FAKE_PDF])
    result = mod.download("2301.07041", output_dir=str(nested))
    assert nested.exists()
    assert Path(result["path"]).exists()
    assert result["skipped"] is False
    assert result["size_kb"] == len(_FAKE_PDF) // 1024


# ---------------------------------------------------------------------------
# 8. search() — start offset propagated; empty feed returns empty list
# ---------------------------------------------------------------------------

def test_search_start_offset_and_empty_feed(monkeypatch):
    mod = load_module()
    empty_feed = _make_feed("")
    seen = _patch_urlopen(monkeypatch, mod, [empty_feed])
    results = mod.search("neural networks", max_results=5, start=20)
    assert results == []
    url = seen["requests"][0].full_url
    params = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
    assert params["start"] == ["20"]
    assert params["max_results"] == ["5"]


# ---------------------------------------------------------------------------
# 9. main() — get/fetch aliases and search return code + JSON
# ---------------------------------------------------------------------------

_MAIN_FEED = _make_feed(
    _make_entry(
        arxiv_id="http://arxiv.org/abs/2301.07041v1",
        title="Main Test Paper",
        authors=["Alice"],
    )
)


@pytest.mark.parametrize("cmd", ["get", "fetch", "search"])
def test_main_commands_return_zero_and_valid_json(monkeypatch, capsys, cmd):
    mod = load_module()
    _patch_urlopen(monkeypatch, mod, [_MAIN_FEED])
    rc = mod.main([cmd, "2301.07041", "--max", "1"])
    assert rc == 0
    data = json.loads(capsys.readouterr().out)
    assert isinstance(data, list)
    assert data[0]["title"] == "Main Test Paper"
