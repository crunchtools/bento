# SPDX-License-Identifier: AGPL-3.0-or-later
"""Emoji shortcode handling: pure logic, no network. Known shortcodes become glyphs, unknown ones
are left untouched, skin-tone modifiers attach, and the reactions normaliser never raises on junk.
"""

from __future__ import annotations

import json
from typing import Any

from bento import emoji

# ---- demojize_to_unicode ---------------------------------------------------------------------


def test_known_shortcode_becomes_glyph() -> None:
    assert emoji.demojize_to_unicode("nice :tada:") == "nice 🎉"
    assert emoji.demojize_to_unicode(":+1: :thumbsup:") == "👍 👍"


def test_unknown_shortcode_left_untouched() -> None:
    # A workspace custom emoji is never guessed at.
    assert emoji.demojize_to_unicode("deploy :shipit: now") == "deploy :shipit: now"


def test_multiple_and_mixed_tokens() -> None:
    assert emoji.demojize_to_unicode(":smile: and :not_an_emoji: and :fire:") == "😄 and :not_an_emoji: and 🔥"


def test_skin_tone_modifier_attaches_to_known_base() -> None:
    assert emoji.demojize_to_unicode(":pray::skin-tone-6:") == "🙏\U0001f3ff"


def test_bare_skin_tone_is_dropped() -> None:
    assert emoji.demojize_to_unicode(":skin-tone-3:") == ""


def test_skin_tone_after_unknown_base_left_verbatim() -> None:
    # Unknown base keeps both the name and the tone token exactly as written.
    assert emoji.demojize_to_unicode(":madeup::skin-tone-4:") == ":madeup::skin-tone-4:"


def test_empty_and_no_colon_input() -> None:
    assert emoji.demojize_to_unicode("") == ""
    assert emoji.demojize_to_unicode("no tokens here") == "no tokens here"


def test_non_string_input_yields_empty_string() -> None:
    none_value: Any = None
    int_value: Any = 123
    assert emoji.demojize_to_unicode(none_value) == ""
    assert emoji.demojize_to_unicode(int_value) == ""


# ---- normalize_reactions ---------------------------------------------------------------------


def test_normalize_reactions_from_name_field() -> None:
    # Slack API shape: {"name": "<bare shortcode>", "count": N}.
    out = emoji.normalize_reactions([{"name": "tada", "count": 3}])
    assert json.loads(out) == [{"emoji": "🎉", "count": 3}]


def test_normalize_reactions_from_emoji_field() -> None:
    # Extension shape: {"emoji": "<glyph or shortcode>"}.
    out = emoji.normalize_reactions([{"emoji": ":fire:", "count": 2}])
    assert json.loads(out) == [{"emoji": "🔥", "count": 2}]


def test_normalize_reactions_accepts_json_string() -> None:
    out = emoji.normalize_reactions(json.dumps([{"name": "smile", "count": 1}]))
    assert json.loads(out) == [{"emoji": "😄", "count": 1}]


def test_normalize_reactions_count_defaults_and_floors_to_one() -> None:
    assert json.loads(emoji.normalize_reactions([{"name": "fire"}])) == [{"emoji": "🔥", "count": 1}]
    assert json.loads(emoji.normalize_reactions([{"name": "fire", "count": 0}])) == [{"emoji": "🔥", "count": 1}]
    assert json.loads(emoji.normalize_reactions([{"name": "fire", "count": "x"}])) == [{"emoji": "🔥", "count": 1}]


def test_normalize_reactions_empty_and_malformed() -> None:
    assert emoji.normalize_reactions(None) == ""
    assert emoji.normalize_reactions("") == ""
    assert emoji.normalize_reactions("not json") == ""
    assert emoji.normalize_reactions({"not": "a list"}) == ""
    assert emoji.normalize_reactions(["junk", 42, {"count": 1}]) == ""  # no emoji/name -> all dropped


def test_normalize_reactions_unknown_custom_emoji_kept_as_literal() -> None:
    # An unknown shortcode has no glyph, so it stays a literal ``:name:`` rather than being dropped.
    out = emoji.normalize_reactions([{"name": "totally_unknown_custom_emoji"}])
    assert json.loads(out) == [{"emoji": ":totally_unknown_custom_emoji:", "count": 1}]


# ---- reactions_to_list -----------------------------------------------------------------------


def test_reactions_to_list_round_trip() -> None:
    stored = emoji.normalize_reactions([{"name": "tada", "count": 2}])
    assert emoji.reactions_to_list(stored) == [{"emoji": "🎉", "count": 2}]


def test_reactions_to_list_empty_and_malformed() -> None:
    assert emoji.reactions_to_list("") == []
    assert emoji.reactions_to_list("not json") == []
    assert emoji.reactions_to_list('{"not": "a list"}') == []


# ---- apply_own_reaction (local-first react/unreact, batch 11) ---------------------------------


def test_apply_own_reaction_add_marks_it_scotts_own() -> None:
    assert json.loads(emoji.apply_own_reaction("", "👍", remove=False)) == [{"emoji": "👍", "count": 1, "mine": True}]
    # Adding an emoji already shown bumps the count and claims it.
    base = json.dumps([{"emoji": "👍", "count": 1}])
    assert json.loads(emoji.apply_own_reaction(base, "👍", remove=False)) == [{"emoji": "👍", "count": 2, "mine": True}]


def test_apply_own_reaction_remove_drops_or_decrements() -> None:
    # The only reaction removed -> the pill goes away entirely.
    assert emoji.apply_own_reaction('[{"emoji": "👍", "count": 1}]', "👍", remove=True) == ""
    # A shared count decrements and drops Scott's own-claim.
    assert json.loads(emoji.apply_own_reaction('[{"emoji": "👍", "count": 2}]', "👍", remove=True)) == [
        {"emoji": "👍", "count": 1}
    ]
    # Removing an emoji that isn't there leaves the set untouched.
    assert json.loads(emoji.apply_own_reaction('[{"emoji": "❤", "count": 1}]', "👍", remove=True)) == [
        {"emoji": "❤", "count": 1}
    ]


def test_apply_own_reaction_never_raises_on_junk() -> None:
    assert emoji.apply_own_reaction("not json", "👍", remove=False) == json.dumps(
        [{"emoji": "👍", "count": 1, "mine": True}], ensure_ascii=False, separators=(",", ":")
    )
    assert emoji.apply_own_reaction("", "", remove=False) == ""
