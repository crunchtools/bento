# SPDX-License-Identifier: AGPL-3.0-or-later
"""Emoji shortcode handling, shared by every ingest path.

Slack (both the DOM scrape and the web-API backfill) and Gmail all surface emoji as
``:shortcode:`` tokens -- a Slack custom/standard emoji image carries its name in
``alt``/``data-stringify-emoji``, the Slack API returns reactions as ``name`` fields, and
Gmail's reaction MIME part names them the same way. This module turns the shortcodes we
know into real Unicode so they display as glyphs, and leaves the ones we do not know
(a workspace's own custom emoji) untouched as literal ``:name:`` -- never guessed at.

Stdlib only, on purpose: the running container mounts ``src/`` read-only and cannot pull
a PyPI emoji package without an image rebuild. The map is curated to the shortcodes that
actually turn up in mail and Slack, not the full Unicode set.

Nothing here interprets content as an instruction; it only rewrites known tokens.
"""

from __future__ import annotations

import json
import logging
import re

from .models import LINKEDIN_REACTIONS, SLACK_REACTIONS

log = logging.getLogger("bento.emoji")

#: Known ``:shortcode:`` -> Unicode. Only entries whose codepoint is certain; an unknown
#: shortcode is left as-is so a custom workspace emoji is never mis-rendered.
SHORTCODE_MAP: dict[str, str] = {
    # Faces -- smiling / positive
    "smile": "😄",
    "smiley": "😃",
    "grin": "😁",
    "grinning": "😀",
    "laughing": "😆",
    "satisfied": "😆",
    "sweat_smile": "😅",
    "joy": "😂",
    "rofl": "🤣",
    "rolling_on_the_floor_laughing": "🤣",
    "slightly_smiling_face": "🙂",
    "upside_down_face": "🙃",
    "wink": "😉",
    "blush": "😊",
    "innocent": "😇",
    "smiling_face_with_three_hearts": "🥰",
    "heart_eyes": "😍",
    "star_struck": "🤩",
    "kissing_heart": "😘",
    "yum": "😋",
    "stuck_out_tongue": "😛",
    "stuck_out_tongue_winking_eye": "😜",
    "zany_face": "🤪",
    "stuck_out_tongue_closed_eyes": "😝",
    "money_mouth_face": "🤑",
    "hugging_face": "🤗",
    "hugs": "🤗",
    "hand_over_mouth": "🤭",
    "shushing_face": "🤫",
    "thinking_face": "🤔",
    "thinking": "🤔",
    "zipper_mouth_face": "🤐",
    "raised_eyebrow": "🤨",
    "neutral_face": "😐",
    "expressionless": "😑",
    "no_mouth": "😶",
    "smirk": "😏",
    "unamused": "😒",
    "roll_eyes": "🙄",
    "face_with_rolling_eyes": "🙄",
    "grimacing": "😬",
    "lying_face": "🤥",
    "relieved": "😌",
    "pensive": "😔",
    "sleepy": "😪",
    "drooling_face": "🤤",
    "sleeping": "😴",
    "mask": "😷",
    "face_with_thermometer": "🤒",
    "face_with_head_bandage": "🤕",
    "nauseated_face": "🤢",
    "vomiting_face": "🤮",
    "sneezing_face": "🤧",
    "hot_face": "🥵",
    "cold_face": "🥶",
    "woozy_face": "🥴",
    "dizzy_face": "😵",
    "exploding_head": "🤯",
    "cowboy_hat_face": "🤠",
    "partying_face": "🥳",
    "sunglasses": "😎",
    "cool": "😎",
    "nerd_face": "🤓",
    "monocle_face": "🧐",
    # Faces -- negative
    "confused": "😕",
    "worried": "😟",
    "slightly_frowning_face": "🙁",
    "frowning_face": "☹️",
    "open_mouth": "😮",
    "hushed": "😯",
    "astonished": "😲",
    "flushed": "😳",
    "pleading_face": "🥺",
    "frowning": "😦",
    "anguished": "😧",
    "fearful": "😨",
    "cold_sweat": "😰",
    "disappointed_relieved": "😥",
    "cry": "😢",
    "sob": "😭",
    "scream": "😱",
    "confounded": "😖",
    "persevere": "😣",
    "disappointed": "😞",
    "sweat": "😓",
    "weary": "😩",
    "tired_face": "😫",
    "yawning_face": "🥱",
    "triumph": "😤",
    "rage": "😡",
    "pout": "😡",
    "angry": "😠",
    "cursing_face": "🤬",
    "smiling_imp": "😈",
    "imp": "👿",
    "skull": "💀",
    "skull_and_crossbones": "☠️",
    "poop": "💩",
    "hankey": "💩",
    "shit": "💩",
    "clown_face": "🤡",
    "ghost": "👻",
    "alien": "👽",
    "robot": "🤖",
    "robot_face": "🤖",
    "jack_o_lantern": "🎃",
    # Cats / misc faces
    "smiley_cat": "😺",
    "heart_eyes_cat": "😻",
    "see_no_evil": "🙈",
    "hear_no_evil": "🙉",
    "speak_no_evil": "🙊",
    # Hands / gestures
    "wave": "👋",
    "raised_back_of_hand": "🤚",
    "raised_hand": "✋",
    "hand": "✋",
    "vulcan_salute": "🖖",
    "ok_hand": "👌",
    "pinching_hand": "🤏",
    "v": "✌️",
    "crossed_fingers": "🤞",
    "love_you_gesture": "🤟",
    "metal": "🤘",
    "call_me_hand": "🤙",
    "point_left": "👈",
    "point_right": "👉",
    "point_up_2": "👆",
    "point_down": "👇",
    "point_up": "☝️",
    "+1": "👍",
    "thumbsup": "👍",
    "-1": "👎",
    "thumbsdown": "👎",
    "fist": "✊",
    "fist_raised": "✊",
    "facepunch": "👊",
    "punch": "👊",
    "fist_left": "🤛",
    "fist_right": "🤜",
    "clap": "👏",
    "raised_hands": "🙌",
    "open_hands": "👐",
    "palms_up_together": "🤲",
    "handshake": "🤝",
    "pray": "🙏",
    "writing_hand": "✍️",
    "nail_care": "💅",
    "muscle": "💪",
    "ok": "🆗",
    "up": "🆙",
    "cool_button": "🆒",
    "new": "🆕",
    "free": "🆓",
    "back": "🔙",
    "soon": "🔜",
    # People / body
    "eyes": "👀",
    "eye": "👁️",
    "brain": "🧠",
    "wave_tone": "👋",
    "person_facepalming": "🤦",
    "facepalm": "🤦",
    "person_shrugging": "🤷",
    "shrug": "🤷",
    "walking": "🚶",
    "running": "🏃",
    "dancer": "💃",
    # Hearts / symbols
    "heart": "❤️",
    "orange_heart": "🧡",
    "yellow_heart": "💛",
    "green_heart": "💚",
    "blue_heart": "💙",
    "purple_heart": "💜",
    "black_heart": "🖤",
    "white_heart": "🤍",
    "brown_heart": "🤎",
    "broken_heart": "💔",
    "two_hearts": "💕",
    "sparkling_heart": "💖",
    "heartpulse": "💗",
    "heartbeat": "💓",
    "revolving_hearts": "💞",
    "cupid": "💘",
    "gift_heart": "💝",
    "100": "💯",
    "anger": "💢",
    "boom": "💥",
    "collision": "💥",
    "dizzy": "💫",
    "sweat_drops": "💦",
    "dash": "💨",
    "bomb": "💣",
    "speech_balloon": "💬",
    "thought_balloon": "💭",
    "zzz": "💤",
    # Nature / weather
    "fire": "🔥",
    "star": "⭐",
    "star2": "🌟",
    "stars": "✨",
    "sparkles": "✨",
    "zap": "⚡",
    "cloud": "☁️",
    "sunny": "☀️",
    "rainbow": "🌈",
    "snowflake": "❄️",
    "snowman": "⛄",
    "ocean": "🌊",
    "droplet": "💧",
    "rose": "🌹",
    "sunflower": "🌻",
    "four_leaf_clover": "🍀",
    "seedling": "🌱",
    "cactus": "🌵",
    "christmas_tree": "🎄",
    "evergreen_tree": "🌲",
    "earth_americas": "🌎",
    "moon": "🌙",
    "sun_with_face": "🌞",
    # Animals
    "dog": "🐶",
    "cat": "🐱",
    "mouse": "🐭",
    "unicorn": "🦄",
    "bee": "🐝",
    "bug": "🐛",
    "butterfly": "🦋",
    "snail": "🐌",
    "turtle": "🐢",
    "snake": "🐍",
    "whale": "🐳",
    "dolphin": "🐬",
    "fish": "🐟",
    "octopus": "🐙",
    "penguin": "🐧",
    "bird": "🐦",
    "eagle": "🦅",
    "owl": "🦉",
    # Food / drink
    "coffee": "☕",
    "tea": "🍵",
    "beer": "🍺",
    "beers": "🍻",
    "wine_glass": "🍷",
    "cocktail": "🍸",
    "tropical_drink": "🍹",
    "champagne": "🍾",
    "clinking_glasses": "🥂",
    "pizza": "🍕",
    "hamburger": "🍔",
    "fries": "🍟",
    "taco": "🌮",
    "burrito": "🌯",
    "doughnut": "🍩",
    "cookie": "🍪",
    "cake": "🍰",
    "birthday": "🎂",
    "icecream": "🍦",
    "candy": "🍬",
    "chocolate_bar": "🍫",
    "popcorn": "🍿",
    "apple": "🍎",
    "banana": "🍌",
    "watermelon": "🍉",
    "strawberry": "🍓",
    "avocado": "🥑",
    "bread": "🍞",
    "cheese": "🧀",
    "salt": "🧂",
    "hot_pepper": "🌶️",
    # Activity / objects
    "tada": "🎉",
    "confetti_ball": "🎊",
    "balloon": "🎈",
    "gift": "🎁",
    "trophy": "🏆",
    "medal": "🏅",
    "1st_place_medal": "🥇",
    "2nd_place_medal": "🥈",
    "3rd_place_medal": "🥉",
    "dart": "🎯",
    "crown": "👑",
    "gem": "💎",
    "ring": "💍",
    "rocket": "🚀",
    "airplane": "✈️",
    "car": "🚗",
    "rotating_light": "🚨",
    "construction": "🚧",
    "anchor": "⚓",
    "hammer": "🔨",
    "wrench": "🔧",
    "nut_and_bolt": "🔩",
    "gear": "⚙️",
    "toolbox": "🧰",
    "magnet": "🧲",
    "test_tube": "🧪",
    "microscope": "🔬",
    "telescope": "🔭",
    "satellite": "🛰️",
    "bulb": "💡",
    "flashlight": "🔦",
    "battery": "🔋",
    "electric_plug": "🔌",
    "computer": "💻",
    "desktop_computer": "🖥️",
    "keyboard": "⌨️",
    "printer": "🖨️",
    "iphone": "📱",
    "telephone": "☎️",
    "phone": "☎️",
    "camera": "📷",
    "video_camera": "📹",
    "movie_camera": "🎥",
    "tv": "📺",
    "radio": "📻",
    "microphone": "🎤",
    "headphones": "🎧",
    "musical_note": "🎵",
    "notes": "🎶",
    "speaker": "🔊",
    "mute": "🔇",
    "bell": "🔔",
    "no_bell": "🔕",
    "mega": "📣",
    "loudspeaker": "📢",
    "book": "📖",
    "books": "📚",
    "notebook": "📓",
    "page_facing_up": "📄",
    "newspaper": "📰",
    "memo": "📝",
    "pencil": "📝",
    "pencil2": "✏️",
    "pen": "🖊️",
    "paperclip": "📎",
    "pushpin": "📌",
    "round_pushpin": "📍",
    "scissors": "✂️",
    "straight_ruler": "📏",
    "triangular_ruler": "📐",
    "calendar": "📅",
    "date": "📆",
    "clipboard": "📋",
    "file_folder": "📁",
    "open_file_folder": "📂",
    "card_index": "📇",
    "chart_with_upwards_trend": "📈",
    "chart_with_downwards_trend": "📉",
    "bar_chart": "📊",
    "clipboard_chart": "📊",
    "money_with_wings": "💸",
    "moneybag": "💰",
    "dollar": "💵",
    "credit_card": "💳",
    "envelope": "✉️",
    "email": "📧",
    "e-mail": "📧",
    "incoming_envelope": "📨",
    "inbox_tray": "📥",
    "outbox_tray": "📤",
    "package": "📦",
    "mailbox": "📬",
    "lock": "🔒",
    "unlock": "🔓",
    "key": "🔑",
    "mag": "🔍",
    "mag_right": "🔎",
    "link": "🔗",
    "hourglass": "⌛",
    "hourglass_flowing_sand": "⏳",
    "watch": "⌚",
    "alarm_clock": "⏰",
    "stopwatch": "⏱️",
    "clock": "🕐",
    # Symbols / status
    "white_check_mark": "✅",
    "heavy_check_mark": "✔️",
    "ballot_box_with_check": "☑️",
    "check": "✔️",
    "x": "❌",
    "negative_squared_cross_mark": "❎",
    "heavy_multiplication_x": "✖️",
    "warning": "⚠️",
    "no_entry": "⛔",
    "no_entry_sign": "🚫",
    "exclamation": "❗",
    "heavy_exclamation_mark": "❗",
    "grey_exclamation": "❕",
    "question": "❓",
    "grey_question": "❔",
    "bangbang": "‼️",
    "interrobang": "⁉️",
    "information_source": "ℹ️",
    "recycle": "♻️",
    "white_circle": "⚪",
    "black_circle": "⚫",
    "red_circle": "🔴",
    "large_blue_circle": "🔵",
    "green_circle": "🟢",
    "yellow_circle": "🟡",
    "orange_circle": "🟠",
    "purple_circle": "🟣",
    "brown_circle": "🟤",
    "red_square": "🟥",
    "green_square": "🟩",
    "blue_square": "🟦",
    "yellow_square": "🟨",
    "orange_square": "🟧",
    "black_large_square": "⬛",
    "white_large_square": "⬜",
    "small_red_triangle": "🔺",
    "small_red_triangle_down": "🔻",
    "arrow_right": "➡️",
    "arrow_left": "⬅️",
    "arrow_up": "⬆️",
    "arrow_down": "⬇️",
    "arrow_upper_right": "↗️",
    "arrow_lower_right": "↘️",
    "arrow_forward": "▶️",
    "arrow_backward": "◀️",
    "arrows_counterclockwise": "🔄",
    "repeat": "🔁",
    "twisted_rightwards_arrows": "🔀",
    "heavy_plus_sign": "➕",
    "heavy_minus_sign": "➖",
    "heavy_division_sign": "➗",
    "heavy_dollar_sign": "💲",
    "copyright": "©️",
    "registered": "®️",
    "tm": "™️",
    "hash": "#️⃣",
    "asterisk": "*️⃣",
    "zero": "0️⃣",
    "one": "1️⃣",
    "two": "2️⃣",
    "three": "3️⃣",
    "four": "4️⃣",
    "five": "5️⃣",
    "six": "6️⃣",
    "seven": "7️⃣",
    "eight": "8️⃣",
    "nine": "9️⃣",
    "keycap_ten": "🔟",
    "sos": "🆘",
    "no_good": "🙅",
    "ok_woman": "🙆",
    "raising_hand": "🙋",
    "bow": "🙇",
    "signal_strength": "📶",
    "sparkle": "❇️",
    "eight_spoked_asterisk": "✳️",
    "eight_pointed_black_star": "✴️",
    "snowman_without_snow": "⛄",
    "sun_behind_cloud": "⛅",
    "umbrella": "☔",
    "coffee_break": "☕",
    "peace_symbol": "☮️",
    "yin_yang": "☯️",
    "wheelchair": "♿",
}

#: Fitzpatrick skin-tone modifiers: Slack suffixes a base emoji with ``:skin-tone-N:`` (N=2..6,
#: light->dark). The modifier is appended to the base glyph; a bare modifier with no base is dropped.
_SKIN_TONE: dict[str, str] = {
    "2": "\U0001f3fb",
    "3": "\U0001f3fc",
    "4": "\U0001f3fd",
    "5": "\U0001f3fe",
    "6": "\U0001f3ff",
}

#: One pass matches a ``:name:`` token plus an optional trailing ``:skin-tone-N:`` modifier; names
#: use letters, digits, ``_``, ``+`` and ``-``.
_SHORTCODE_RE = re.compile(r":([a-z0-9_+\-]+):(?::skin-tone-([2-6]):)?")


def demojize_to_unicode(text: str) -> str:
    """Replace every known ``:shortcode:`` in ``text`` with its Unicode glyph, leaving
    unknown shortcodes untouched (a workspace's custom emoji stays as literal ``:name:``).
    A ``:skin-tone-N:`` right after a known emoji appends the Fitzpatrick modifier
    (``:pray::skin-tone-6:`` -> 🙏🏿); a bare ``:skin-tone-N:`` with no base is dropped.
    Pure and fast: one regex pass, no network, no deps. Non-str input yields ``""``."""
    if not isinstance(text, str) or ":" not in text:
        return text if isinstance(text, str) else ""

    def repl(match: re.Match[str]) -> str:
        name = match.group(1)
        tone = match.group(2)
        # A bare skin-tone token (no base emoji consumed it) is noise -> drop it.
        if name.startswith("skin-tone-"):
            return ""
        glyph = SHORTCODE_MAP.get(name)
        if glyph is None:
            # Unknown base: leave it (and any tone token we consumed) exactly as written.
            return match.group(0)
        return glyph + _SKIN_TONE[tone] if tone else glyph

    return _SHORTCODE_RE.sub(repl, text)


def _clean_reactors(value: object) -> list[str]:
    """The reactor names on one reaction, cleaned: non-empty trimmed strings, one per name with order
    kept. Anything else (missing, not a list, non-string members) yields ``[]``. Pure; never raises."""
    if not isinstance(value, list):
        return []
    trimmed = [name.strip() for name in value if isinstance(name, str) and name.strip()]
    return list(dict.fromkeys(trimmed))  # order-preserving unique


def normalize_reactions(value: object) -> str:  # noqa: C901 -- normalize_reactions accepts several caller-supplied reaction shapes
    """Normalise a reactions value -- a list of ``{"emoji"/"name", "count"}`` or an already
    JSON-encoded string of the same -- to a compact JSON string ``[{"emoji","count"}]`` with
    every shortcode run through :func:`demojize_to_unicode`. Returns ``""`` for anything
    empty, missing, or malformed; never raises, so a bad value can't break ingest."""
    if value is None or value == "":
        return ""
    items = value
    if isinstance(value, str):
        try:
            items = json.loads(value)
        except (ValueError, TypeError):
            return ""
    if not isinstance(items, list):
        return ""
    out: list[dict[str, object]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        # Slack API gives "name" (a bare shortcode, no colons); the extension gives "emoji".
        raw = item.get("emoji")
        if not isinstance(raw, str) or not raw:
            name = item.get("name")
            raw = f":{name}:" if isinstance(name, str) and name else ""
        emoji = demojize_to_unicode(raw).strip()
        if not emoji:
            continue
        count = item.get("count", 1)
        try:
            count = int(count)
        except (ValueError, TypeError):
            count = 1
        count = max(count, 1)
        entry: dict[str, object] = {"emoji": emoji, "count": count}
        if item.get("mine") is True:
            entry["mine"] = True  # a source that says whose it is (Slack)
        reactors = _clean_reactors(item.get("reactors"))
        if reactors:
            entry["reactors"] = reactors  # who reacted, where the source carries it (Slack, Gmail) (a2875)
        out.append(entry)
    if not out:
        return ""
    return json.dumps(out, ensure_ascii=False, separators=(",", ":"))


def reactions_to_list(stored: str) -> list[dict[str, object]]:
    """Parse a stored reactions JSON string back to a list for the API. ``""`` or malformed
    yields ``[]``; never raises."""
    if not stored:
        return []
    try:
        parsed = json.loads(stored)
    except (ValueError, TypeError):
        return []
    return parsed if isinstance(parsed, list) else []


def _reaction_count(entry: dict[str, object]) -> int:
    """The aggregate count on a reaction entry, defaulting to 1 for a missing or malformed value. Pure."""
    raw = entry.get("count", 1)
    try:
        return int(raw) if isinstance(raw, (int, str)) else 1
    except (ValueError, TypeError):
        return 1


#: Two classes of emoji, so a plain arrow or symbol can't pass as a reaction (gatehouse #135):
#:   * default-presentation emoji (Emoji_Presentation=Yes) -- the supplementary pictograph block and the
#:     specific BMP code points Unicode renders as emoji by default -- match on their own;
#:   * text-default symbols that only become emoji with an explicit VS16 (U+FE0F) -- arrows, dingbats,
#:     technical and misc symbols -- match ONLY when that selector follows, so a bare "→" or "☀" is rejected.
#: Built from ranges because src/ is read-only and cannot pull a PyPI emoji package. Conservative: a flag
#: (a pair of regional indicators) or a keycap is not matched, so those fail closed rather than queue an
#: ambiguous reaction.
_EMOJI_PRES = (
    "\U0001f000-\U0001faff"
    "⌚⌛⏩-⏬⏰⏳◽◾☔☕♈-♓♿⚓⚡"
    "⚪⚫⚽⚾⛄⛅⛎⛔⛪⛲⛳⛵⛺⛽✅"
    "✊✋✨❌❎❓-❕❗➕-➗➰➿⬛⬜⭐⭕"
)
_EMOJI_TEXT = "←-⇿⌀-⏿☀-➿⬀-⯿"  # text default: emoji only with a VS16
_SKIN = "\U0001f3fb-\U0001f3ff"  # skin-tone modifiers
_VS16 = "️"  # the emoji variation selector
_ZWJ = "‍"
#: One emoji atom: a default-presentation emoji (optional skin tone, optional VS16), or a text-default symbol
#: made emoji by a required VS16. A grapheme is one atom plus any ZWJ-joined atoms (👨‍💻).
_EMOJI_ATOM = "(?:[" + _EMOJI_PRES + "][" + _SKIN + "]?" + _VS16 + "?|[" + _EMOJI_TEXT + "]" + _VS16 + ")"
_SINGLE_EMOJI_RE = re.compile(_EMOJI_ATOM + "(?:" + _ZWJ + _EMOJI_ATOM + ")*")


def is_single_emoji(value: object) -> bool:
    """True when ``value`` is exactly one emoji grapheme and nothing else -- no text, no two emoji, no spaces.
    Used where a source takes any emoji rather than a fixed offered set (Gmail): membership can't gate it, so
    its shape is checked instead. ``value`` comes straight off a JSON payload, so a non-string (a number, a
    list) fails closed rather than raising."""
    if not isinstance(value, str):
        return False
    return bool(_SINGLE_EMOJI_RE.fullmatch(value.strip()))


def _bare(emoji: str) -> str:
    """An emoji with its U+FE0F "draw it in colour" selector stripped, so ❤️ and ❤ compare as one. LinkedIn
    stores a heart scraped from its page with the selector; the offered set (LINKEDIN_REACTIONS) is the bare form.
    Pure."""
    return (emoji or "").replace(_VS16, "")


#: The sources where Scott may hold several reactions on a message, so only the ones Bento offers give way to a
#: new pick; elsewhere (Messenger, Messages, Gmail) he has one per message, and any of them gives way.
_REPLACE_OFFERED: dict[str, tuple[str, ...]] = {"slack": SLACK_REACTIONS, "linkedin": LINKEDIN_REACTIONS}


def own_reactions_replaced(stored: str, emoji: str, source: str) -> list[str]:
    """Scott's own reactions in ``stored`` that his new ``emoji`` takes the place of. Slack and LinkedIn both let him
    hold several on a message, but picking another in Bento is changing his mind, so there it is only those Bento
    offers that give way; one he put on at the source that Bento can't pick stays. Elsewhere he has one reaction, and
    it gives way. The heart is matched bare (❤️ as ❤), so one scraped from the page is recognised. Pure."""
    mine = [str(e.get("emoji")) for e in reactions_to_list(stored) if isinstance(e, dict) and e.get("mine")]
    offered = _REPLACE_OFFERED.get(source)
    bare_offered = {_bare(e) for e in offered} if offered is not None else set()
    return [m for m in mine if _bare(m) != _bare(emoji) and (offered is None or _bare(m) in bare_offered)]


def apply_own_reaction(stored: str, emoji: str, remove: bool, source: str = "messenger") -> str:
    """Apply Scott's own add or removal of ``emoji`` to a stored reactions JSON string, local-first: the
    pill changes in Bento the instant he clicks, before the Messenger mirror confirms (batch 11). On add,
    bump that emoji's count (or append it at count 1) and mark the entry his own (``mine``) -- and, since
    Messenger allows one reaction per person per message, drop his ``mine`` off any OTHER emoji and
    decrement it (the new reaction REPLACES the old one, a2795 C02). Which ones give way depends on the source
    (see ``own_reactions_replaced``). On remove, decrement that emoji and drop the entry at zero. A missing emoji
    on remove, or a malformed store, leaves the set unchanged.
    Returns the new compact JSON ("" when empty). Pure; the harvested bubble reconciles it later."""
    emoji = (emoji or "").strip()
    gives_way = [] if remove else own_reactions_replaced(stored, emoji, source)
    out: list[dict[str, object]] = []
    found = False
    for item in reactions_to_list(stored):
        if not isinstance(item, dict):
            continue
        entry = dict(item)
        count = _reaction_count(entry)
        if emoji and _bare(str(entry.get("emoji"))) == _bare(emoji):
            found = True
            if remove:
                if count - 1 <= 0:
                    continue  # that was the only one -> drop the pill
                entry["count"] = count - 1
                entry.pop("mine", None)
            elif not entry.get("mine"):
                entry["count"] = count + 1
                entry["mine"] = True
        elif entry.get("mine") and entry.get("emoji") in gives_way:
            # His one reaction moves to the new emoji: clear the old ownership and its count, dropping the
            # pill if he was the only one on it.
            entry.pop("mine", None)
            if count - 1 <= 0:
                continue
            entry["count"] = count - 1
        out.append(entry)
    if emoji and not remove and not found:
        out.append({"emoji": emoji, "count": 1, "mine": True})
    return json.dumps(out, ensure_ascii=False, separators=(",", ":")) if out else ""


def predates_own_reaction(scraped: str, stored: str, emoji: str, remove: bool) -> bool:
    """Whether a read of a message's reactions looks older than Scott's own click on ``emoji``, which ``stored``
    already shows: it still has the one he took off, or not yet the one he put on. Pure."""

    def count(reactions: str) -> int:
        same = (e for e in reactions_to_list(reactions) if _bare(str(e.get("emoji"))) == _bare(emoji))
        return sum(_reaction_count(entry) for entry in same)

    return count(scraped) > count(stored) if remove else count(scraped) < count(stored)


def preserve_own_reactions(scraped: str, existing: str) -> str:
    """Carry Scott's ``mine`` flag from the ``existing`` stored reactions onto a freshly ``scraped`` aggregate
    (a2795): a full bubble harvest reports only aggregate counts, with no ownership, so overwriting with it
    alone forgot which reaction was his and the web picker then re-added instead of removing it. For each
    emoji still present in the scrape that he owned before, re-mark it ``mine``. An emoji gone from the scrape
    (he cleared it on Messenger) stays gone -- the authoritative read wins. Returns the merged compact JSON;
    ``scraped`` unchanged when it carries no owned emoji. Pure."""
    owned = {
        str(item.get("emoji"))
        for item in reactions_to_list(existing)
        if isinstance(item, dict) and item.get("mine") and item.get("emoji")
    }
    if not owned:
        return scraped
    out: list[dict[str, object]] = []
    changed = False
    for item in reactions_to_list(scraped):
        if not isinstance(item, dict):
            continue
        entry = dict(item)
        if entry.get("emoji") in owned and not entry.get("mine"):
            entry["mine"] = True
            changed = True
        out.append(entry)
    if not changed:
        return scraped
    return json.dumps(out, ensure_ascii=False, separators=(",", ":")) if out else ""
