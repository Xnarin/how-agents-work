import operator

from packaging.specifiers import SpecifierSet


def test_comparison_invalid_string() -> None:
    """Verbatim upstream regression test from pypa/packaging#1638."""
    assert SpecifierSet(">=1") != "lolwat"
    assert not SpecifierSet(">=1") == "lolwat"
    assert operator.ne("lolwat", SpecifierSet(">=1"))
    assert not operator.eq("lolwat", SpecifierSet(">=1"))
    assert operator.not_(operator.contains([SpecifierSet(">=1")], "lolwat"))
