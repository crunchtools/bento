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


def test_normalize_reactions_keeps_reactors_cleaned_and_deduped() -> None:
    # ``reactors`` (who reacted) survives normalization: trimmed, one per name with order kept, non-strings dropped.
    out = emoji.normalize_reactions(
        [{"name": "tada", "count": 2, "reactors": ["  Alice ", "Bob", "Alice", "", 7, None]}]
    )
    assert json.loads(out) == [{"emoji": "🎉", "count": 2, "reactors": ["Alice", "Bob"]}]


def test_normalize_reactions_drops_empty_or_nonlist_reactors() -> None:
    # No ``reactors`` key is added when the source carries none (or a malformed value).
    assert json.loads(emoji.normalize_reactions([{"name": "fire", "reactors": []}])) == [{"emoji": "🔥", "count": 1}]
    assert json.loads(emoji.normalize_reactions([{"name": "fire", "reactors": "Alice"}])) == [
        {"emoji": "🔥", "count": 1}
    ]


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


def test_apply_own_reaction_add_replaces_my_previous_reaction() -> None:
    # Messenger allows one reaction per person per message: a new one REPLACES the old (a2795 C02). When
    # Scott owned 😆 alone, reacting 👍 drops 😆 and leaves only his 👍.
    base = json.dumps([{"emoji": "😆", "count": 1, "mine": True}])
    assert json.loads(emoji.apply_own_reaction(base, "👍", remove=False)) == [{"emoji": "👍", "count": 1, "mine": True}]
    # When others also had his previous emoji, it decrements and keeps the pill (minus his claim).
    shared = json.dumps([{"emoji": "😆", "count": 2, "mine": True}])
    assert json.loads(emoji.apply_own_reaction(shared, "👍", remove=False)) == [
        {"emoji": "😆", "count": 1},
        {"emoji": "👍", "count": 1, "mine": True},
    ]
    # Re-adding the emoji he already owns is a no-op, not a double-count.
    mine = json.dumps([{"emoji": "👍", "count": 1, "mine": True}])
    assert json.loads(emoji.apply_own_reaction(mine, "👍", remove=False)) == [{"emoji": "👍", "count": 1, "mine": True}]


def test_apply_own_reaction_never_raises_on_junk() -> None:
    assert emoji.apply_own_reaction("not json", "👍", remove=False) == json.dumps(
        [{"emoji": "👍", "count": 1, "mine": True}], ensure_ascii=False, separators=(",", ":")
    )
    assert emoji.apply_own_reaction("", "", remove=False) == ""


# ---- own_reactions_replaced (which of his give way to a new pick, a2795 C02 / a2915) --------------


def test_own_reactions_replaced_one_per_message_sources_give_up_any() -> None:
    # Messenger/Messages/Gmail hold one reaction per person: whatever he had gives way to the new pick.
    stored = json.dumps([{"emoji": "😆", "count": 1, "mine": True}])
    assert emoji.own_reactions_replaced(stored, "👍", "messenger") == ["😆"]
    assert emoji.own_reactions_replaced(stored, "😆", "messenger") == []  # re-pick of the same: nothing replaced


def test_own_reactions_replaced_slack_and_linkedin_only_what_bento_offers() -> None:
    # Slack and LinkedIn let him hold several; only the ones Bento offers give way, a source-only one stays.
    stored = json.dumps([{"emoji": "👍", "count": 1, "mine": True}, {"emoji": "🔥", "count": 1, "mine": True}])
    assert emoji.own_reactions_replaced(stored, "❤️", "slack") == ["👍"]  # 🔥 isn't offered, so it stays
    assert emoji.own_reactions_replaced(stored, "❤", "linkedin") == ["👍"]


def test_own_reactions_replaced_matches_the_heart_bare() -> None:
    # A heart scraped from the page carries U+FE0F; it is recognised as the offered bare ❤ either way round.
    stored_with = json.dumps([{"emoji": "❤️", "count": 1, "mine": True}])
    assert emoji.own_reactions_replaced(stored_with, "👍", "linkedin") == ["❤️"]
    # Re-picking the same heart in its bare form replaces nothing: it is the one he already has.
    assert emoji.own_reactions_replaced(stored_with, "❤", "linkedin") == []


def test_apply_own_reaction_remove_matches_a_scraped_heart_with_its_selector() -> None:
    # Removing bare ❤ clears a stored ❤️ (with U+FE0F): the two are one reaction (a2915).
    assert emoji.apply_own_reaction('[{"emoji": "❤️", "count": 1, "mine": true}]', "❤", remove=True) == ""


# ---- preserve_own_reactions (carry the 'mine' flag across a scrape overwrite, a2795 C02) ----------


def test_preserve_own_reactions_carries_the_mine_flag_onto_the_scrape() -> None:
    # A full harvest reports only aggregate counts; Scott's own 👍 must stay flagged his, or the picker
    # re-adds instead of removing (r5090156736 / C02).
    scraped = '[{"emoji": "👍", "count": 3}, {"emoji": "❤", "count": 1}]'
    existing = '[{"emoji": "👍", "count": 2, "mine": true}]'
    assert json.loads(emoji.preserve_own_reactions(scraped, existing)) == [
        {"emoji": "👍", "count": 3, "mine": True},
        {"emoji": "❤", "count": 1},
    ]


def test_preserve_own_reactions_lets_an_authoritative_clear_win() -> None:
    # He cleared 👍 on Messenger, so the scrape no longer has it -- it stays gone, not resurrected.
    heart_only = '[{"emoji": "❤", "count": 1}]'
    assert emoji.preserve_own_reactions(heart_only, '[{"emoji": "👍", "count": 1, "mine": true}]') == heart_only
    # Nothing owned before -> the scrape is returned unchanged.
    assert emoji.preserve_own_reactions('[{"emoji": "👍", "count": 1}]', "") == '[{"emoji": "👍", "count": 1}]'


# ---- is_single_emoji (Gmail takes any one emoji, not a fixed offered set, a2850 S21) --------------


def test_is_single_emoji_accepts_one_grapheme_and_rejects_the_rest() -> None:
    # One pictograph, with or without a variation selector, a skin-tone modifier, or a ZWJ sequence.
    assert emoji.is_single_emoji("👍")
    assert emoji.is_single_emoji("❤️")
    assert emoji.is_single_emoji("👍🏽")
    assert emoji.is_single_emoji("👨‍💻")
    assert emoji.is_single_emoji(" 😀 ")  # surrounding space is stripped
    # Two emoji, text, a mix, or nothing all fail closed -- never queue an ambiguous Gmail reaction.
    assert not emoji.is_single_emoji("👍😀")
    assert not emoji.is_single_emoji("nope")
    assert not emoji.is_single_emoji("👍 ok")
    assert not emoji.is_single_emoji("")
    # A plain arrow or symbol is NOT an emoji: a text-default character only counts with an explicit VS16,
    # so the bare form fails and the VS16 form passes (gatehouse #135).
    assert not emoji.is_single_emoji("→")  # plain right arrow
    assert not emoji.is_single_emoji("←")
    assert not emoji.is_single_emoji("☀")  # bare sun is text-presentation
    assert not emoji.is_single_emoji("➡")
    assert emoji.is_single_emoji("☀️")  # with VS16 it is the sun emoji
    assert emoji.is_single_emoji("➡️")
    assert emoji.is_single_emoji("↔️")
    assert emoji.is_single_emoji("✅")  # a default-presentation emoji matches bare
    # Straight off a JSON payload: a truthy non-string (a number, a list) fails closed, never raises.
    assert not emoji.is_single_emoji(5)
    assert not emoji.is_single_emoji(["😀"])
    assert not emoji.is_single_emoji(None)


def test_a_read_that_shows_his_new_heart_is_not_older_than_his_click() -> None:
    stored = '[{"emoji":"\u2764","count":1,"mine":true}]'  # as Bento's menu writes it
    shown = '[{"emoji":"\u2764\ufe0f","count":1}]'  # as LinkedIn's page does
    assert not emoji.predates_own_reaction(shown, stored, "\u2764", remove=False)
    assert emoji.predates_own_reaction(shown, "", "\u2764", remove=True)
