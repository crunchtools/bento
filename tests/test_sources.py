# SPDX-License-Identifier: AGPL-3.0-or-later
"""The source registry (S1): every descriptor covers the catalogue, ids and URL hosts
match the extension manifest, the registry is fail-closed, and GET /api/sources serves
the five built-ins. No live service, no store content."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from bento.eml import DEFAULT_SOURCE, KNOWN_SOURCES
from bento.sources import (
    CATALOGUE,
    SOURCES,
    SourceDescriptor,
    all_sources,
    capability,
    fixed_account_url,
    register,
)
from bento.sources._contract import Recovery, existing_thread_id
from bento.store import Store
from bento.webserver import BentoApp

_REPO = Path(__file__).resolve().parent.parent
_MANIFEST = _REPO / "extension" / "chrome" / "manifest.json"


def test_known_sources_unchanged() -> None:
    # S1 must not change the five sources Bento ships.
    assert KNOWN_SOURCES == ("gmail", "slack", "messages", "messenger", "linkedin")
    assert DEFAULT_SOURCE == "gmail"
    assert tuple(d.id for d in all_sources()) == KNOWN_SOURCES


def test_every_descriptor_covers_every_action() -> None:
    for d in all_sources():
        assert set(d.capabilities) == set(CATALOGUE), f"{d.id} capabilities != catalogue"
        for action, tier in d.capabilities.items():
            assert tier in ("native", "bento", "n/a")
            if tier == "n/a":
                assert d.reasons.get(action), f"{d.id}: n/a {action} needs a reason"


def test_url_pattern_hosts_match_manifest() -> None:
    manifest = json.loads(_MANIFEST.read_text(encoding="utf-8"))
    hosts = {
        re.sub(r"^https://", "", p).split("/")[0] for p in manifest["host_permissions"] if p.startswith("https://")
    }
    for d in all_sources():
        host = re.sub(r"^https://", "", d.url_example).split("/")[0]
        assert host in hosts, f"{d.id} host {host} not in manifest host_permissions"
        # The stored URL example must satisfy the descriptor's own pattern.
        assert re.match(d.url_pattern, d.url_example), f"{d.id} example fails its pattern"


def test_fixed_and_multi_account_flags() -> None:
    by_id = {d.id: d for d in all_sources()}
    assert by_id["gmail"].multi_account and by_id["slack"].multi_account
    for sid in ("messages", "messenger", "linkedin"):
        assert not by_id[sid].multi_account
        assert by_id[sid].fixed_account == sid
    # Texts and chats are personal by design; Gmail and Slack default to Vertex.
    assert not by_id["gmail"].personal and not by_id["slack"].personal
    for sid in ("messages", "messenger", "linkedin"):
        assert by_id[sid].personal


def test_fixed_account_url_from_descriptors() -> None:
    # The fixed account URL is now derived from the descriptor (S10/D4, replacing ACCOUNT_URL_SPECS):
    # a single-account source gets its example URL at creation, gmail/slack get '' and learn it later.
    assert fixed_account_url("messages") == "https://messages.google.com/web/"
    assert fixed_account_url("messenger") == "https://www.messenger.com/"
    assert fixed_account_url("linkedin") == "https://www.linkedin.com/messaging/"
    assert fixed_account_url("gmail") == ""  # multi-account: learns its /mail/u/N/ URL from the first tab
    assert fixed_account_url("slack") == ""
    assert fixed_account_url("nope") == ""  # unknown source fails closed to no fixed URL
    # Every single-account source's fixed URL must match its own url_pattern (so it validates on store).
    for descriptor in all_sources():
        if not descriptor.multi_account:
            assert re.match(descriptor.url_pattern, fixed_account_url(descriptor.id)), descriptor.id


def test_messages_recovery_is_reattach_only() -> None:
    # The hard rule: Google Messages is never reloaded or opened (spec §4.1).
    r = SOURCES["messages"].recovery
    assert r.wake_tries == 0
    assert r.reattach_only is True
    assert r.open_tab is False
    assert r.open_cap == 0


def test_capability_is_fail_closed() -> None:
    assert capability("gmail", "read") == "native"
    # Slack archive is native: a DM/group DM closes in Slack (a channel's archive stays Bento-local).
    assert capability("slack", "archive") == "native"
    assert capability("slack", "unarchive") == "native"
    assert capability("gmail", "react") == "native"
    # Unknown source or action is n/a, never native.
    assert capability("nope", "read") == "n/a"
    assert capability("gmail", "teleport") == "n/a"


def test_register_refuses_duplicate_id() -> None:
    with pytest.raises(ValueError, match="already registered"):
        register(SOURCES["gmail"])


def test_register_and_capability_for_a_sixth_source() -> None:
    sixth = SourceDescriptor(
        id="_fake",
        label="Fake",
        url_pattern=r"^https://fake\.example\.com/$",
        url_example="https://fake.example.com/",
        multi_account=False,
        fixed_account="_fake",
        personal=True,
        default_lookback_days=14,
        capabilities=dict.fromkeys(CATALOGUE, "n/a"),
        reasons=dict.fromkeys(CATALOGUE, "test source"),
        recovery=Recovery(0, False, True, False, 0, 0),
        health_cadence_s=600,
    )
    try:
        register(sixth)
        assert capability("_fake", "read") == "n/a"
        assert SOURCES["_fake"] is sixth
    finally:
        SOURCES.pop("_fake", None)


def test_descriptor_rejects_missing_action() -> None:
    caps = {a: "n/a" for a in CATALOGUE if a != "read"}
    with pytest.raises(ValueError, match="missing"):
        SourceDescriptor(
            id="_bad",
            label="Bad",
            url_pattern=r"^x$",
            url_example="x",
            multi_account=False,
            fixed_account=None,
            personal=False,
            default_lookback_days=None,
            capabilities=caps,
            reasons=dict.fromkeys(caps, "r"),
            recovery=Recovery(0, False, True, False, 0, 0),
            health_cadence_s=600,
        )


def test_existing_thread_id_locates_only_real_conversations() -> None:
    assert existing_thread_id("linkedin:abc", "linkedin") == "abc"
    assert existing_thread_id("linkedin:derived:x", "linkedin") is None  # derived: not locatable
    assert existing_thread_id("linkedin:", "linkedin") is None  # empty tail
    assert existing_thread_id("gmail:abc", "linkedin") is None  # another source's thread


def test_send_guards_and_retry_hints_are_declared() -> None:
    # S3: each source's send guard lives on its descriptor; strings are unchanged.
    assert SOURCES["slack"].send_refusal({"slack_channel": "", "thread_id": ""})
    assert SOURCES["slack"].send_refusal({"slack_channel": "C1", "thread_id": "slack:C1"}) is None
    assert SOURCES["messages"].send_refusal({"thread_id": ""})
    assert SOURCES["messages"].send_refusal({"thread_id": "messages:x"}) is None
    # A bare prefix or a derived id names no locatable conversation, so it is refused too.
    assert SOURCES["messages"].send_refusal({"thread_id": "messages:"})
    assert SOURCES["messages"].send_refusal({"thread_id": "messages:derived:x"})
    assert SOURCES["linkedin"].send_refusal({"thread_id": ""})
    assert SOURCES["linkedin"].send_refusal({"thread_id": "linkedin:x"}) is None
    # Gmail and Messenger declare no extra send guard.
    assert SOURCES["gmail"].send_refusal is None
    assert SOURCES["messenger"].send_refusal is None
    assert "Google Messages" in SOURCES["messages"].send_retry_hint
    assert "LinkedIn" in SOURCES["linkedin"].send_retry_hint


def test_labels_are_bento_local_on_chat_sources() -> None:
    # S12: Messenger and LinkedIn have no native labels, so label is Bento-local (the "bento" tier), not
    # "n/a" -- the UI reads this to enable the label control. A bento-tier action carries no n/a reason.
    for sid in ("messenger", "linkedin", "slack"):
        assert SOURCES[sid].capabilities["label"] == "bento", sid
        assert "label" not in SOURCES[sid].reasons, sid
    # Gmail keeps native labels (its own Gmail labels, mirrored).
    assert SOURCES["gmail"].capabilities["label"] == "native"


def test_server_action_gates_by_descriptor() -> None:
    # S11: perform_action's refusals read these fields instead of naming sources.
    for sid in ("gmail", "slack", "messages"):
        assert SOURCES[sid].menu_actions == frozenset()  # no mute/unmute/delete at the service
        assert SOURCES[sid].has_trash is True
        assert SOURCES[sid].reports_spam is True
        assert SOURCES[sid].spam_requires_e2ee is False
        assert SOURCES[sid].delete_requires_confirm is False
    for sid in ("messenger", "linkedin"):
        assert SOURCES[sid].menu_actions == frozenset({"mute", "unmute", "delete"})
        assert SOURCES[sid].has_trash is False
    assert SOURCES["messenger"].spam_requires_e2ee is True
    assert SOURCES["messenger"].reports_spam is True
    assert SOURCES["linkedin"].reports_spam is False
    assert SOURCES["linkedin"].delete_requires_confirm is True


def test_new_message_and_picker_declarations() -> None:
    # S3b: new message on Slack and Google Messages becomes native via the picker.
    assert SOURCES["slack"].capabilities["new_message"] == "native"
    assert SOURCES["messages"].capabilities["new_message"] == "native"
    assert "new_message" not in SOURCES["slack"].reasons
    assert "new_message" not in SOURCES["messages"].reasons
    # a2866: LinkedIn composes via the picker too, at the same level as Slack and Google Messages.
    assert SOURCES["linkedin"].capabilities["new_message"] == "native"
    assert "new_message" not in SOURCES["linkedin"].reasons
    # Every chat source picks its recipient from known conversations; Gmail types an address.
    for sid in ("slack", "messages", "messenger", "linkedin"):
        assert SOURCES[sid].requires_picker is True, sid
    assert SOURCES["gmail"].requires_picker is False
    # S10/D3: Messenger's, LinkedIn's and Slack's own search can start a brand-new chat; Google Messages' picker
    # resolves a name to an existing conversation only.
    for sid in ("messenger", "linkedin", "slack"):
        assert SOURCES[sid].picker_new_from_search is True, sid
    for sid in ("gmail", "messages"):
        assert SOURCES[sid].picker_new_from_search is False, sid
    # a2911: on Google Messages a typed phone number starts a conversation; a typed name still doesn't.
    assert [sid for sid in KNOWN_SOURCES if SOURCES[sid].picker_new_from_number] == ["messages"]
    # a2869, a2941: there a typed name is not enough, the person has to be picked from who the service found. Slack
    # takes one at a time.
    assert {sid for sid in KNOWN_SOURCES if SOURCES[sid].picker_people_search} == {"linkedin", "slack"}
    assert SOURCES["linkedin"].picker_people_group is True
    assert SOURCES["slack"].picker_people_group is False


def test_api_sources_returns_the_five(tmp_path: Path) -> None:
    web = tmp_path / "web"
    web.mkdir()
    (web / "index.html").write_text("<html><body>Bento</body></html>", encoding="utf-8")
    (web / "app.js").write_text("// bento", encoding="utf-8")
    ext = tmp_path / "ext"
    ext.mkdir()
    (ext / "manifest.json").write_text("{}", encoding="utf-8")
    app = BentoApp(Store(":memory:"), web_dir=web, extension_dir=ext, version="9.9.9")
    data = json.loads(app.handle("GET", "/api/sources", None, b"").body)
    rows = data["sources"]
    assert [r["id"] for r in rows] == list(KNOWN_SOURCES)
    gmail = rows[0]
    assert gmail["label"] == "Gmail"
    assert gmail["capabilities"]["read"] == "native"
    assert gmail["recovery"]["open_tab"] is True
    assert "health_cadence_s" in gmail
    assert gmail["requires_picker"] is False  # the web picker (S10) reads this per source
    # S10/D3: the From-ladder and picker read picker_new_from_search per source (Messenger alone can search).
    assert gmail["picker_new_from_search"] is False
    assert next(r for r in rows if r["id"] == "messenger")["picker_new_from_search"] is True
    # a2869: LinkedIn can start a new conversation, but only with a person picked from its people search, so
    # the web never offers to send to a typed name.
    linkedin_row = next(r for r in rows if r["id"] == "linkedin")
    assert linkedin_row["capabilities"]["new_message"] == "native"
    assert linkedin_row["picker_new_from_search"] is True
    assert linkedin_row["picker_people_search"] is True
    # Gmail takes any single emoji, so the web offers a free emoji input, not the quick six; the chat
    # sources carry their quick set in the web and declare no any-emoji input.
    assert gmail["reaction_set"] == "any"
    assert next(r for r in rows if r["id"] == "slack")["reaction_set"] is None
    # a2875/a2878: the reader reads reaction_reactors per source to decide whether to name who reacted on hover.
    # Gmail and Slack carry reactor identities in structured data; a2878 adds the chat sources, which read the
    # reactor names from each page's own reaction UI (read-only).
    for sid in ("gmail", "slack", "messages", "messenger", "linkedin"):
        assert next(r for r in rows if r["id"] == sid)["reaction_reactors"] is True
    # The endpoint carries declaration only -- no account URL or content.
    assert "url_example" in gmail and gmail["url_example"].startswith("https://mail.google.com/")
    messages = next(r for r in rows if r["id"] == "messages")
    assert messages["recovery"]["reattach_only"] is True
    # S9a/D2: the per-driver mirror toggle reads mirror_setting + mirror_actions from the descriptor.
    # Messenger has both (a toggle renders); Gmail has a setting but no actions (its own @-label block);
    # Slack mirrors archive/unarchive but declares no setting, so it goes out live with no toggle (like LinkedIn).
    messenger = next(r for r in rows if r["id"] == "messenger")
    assert messenger["mirror_setting"] == "messenger_mirror"
    assert "archive" in messenger["mirror_actions"]
    assert gmail["mirror_setting"] == "gmail_label_mirror"
    assert gmail["mirror_actions"] == []
    slack = next(r for r in rows if r["id"] == "slack")
    assert slack["mirror_setting"] is None
    assert slack["mirror_actions"] == ["archive", "unarchive"]
    # B9 (a2871): every source that can reach a web history search declares it, so the web UI submits a
    # platform phrase search for the account off the flag, never a source name. Google Messages' web app has
    # NO message search (Dolza 2 probe 2027-01-01, a2943): it declares search False and stays stored-search
    # only, so it alone is False and the other four are True.
    for row in rows:
        want = row["id"] != "messages"
        assert row["search"] is want, row["id"]
    assert SOURCES["messages"].has_search is False
    assert all(SOURCES[sid].has_search is True for sid in KNOWN_SOURCES if sid != "messages")


def test_placement_opt_in_per_source() -> None:
    # a2892: every built-in has a complete-list read it reconciles placement from; the authoritative walk-count
    # sweep (bring-back + gone-at-source + high-water) is declared only by the sources that drive it.
    assert all(SOURCES[s].placement.complete_list_read for s in KNOWN_SOURCES)
    assert {s for s in KNOWN_SOURCES if SOURCES[s].placement.authoritative_sweep} == {"messenger", "linkedin"}
    assert SOURCES["linkedin"].placement.per_thread_places is True
    assert SOURCES["messenger"].placement.message_requests is True
    # Gmail alone keeps its archive at the source, vouches from its own inbox view, and re-queues a stale archive.
    assert SOURCES["gmail"].placement.server_view_membership is True
    assert SOURCES["gmail"].placement.server_view_restore is True
    assert SOURCES["gmail"].placement.repush_unapplied is True
    assert SOURCES["gmail"].placement.dom_list is False
    # The whole-drawn-list (DOM) sources add un-floored; Gmail/Slack page a windowed search.
    assert {s for s in KNOWN_SOURCES if SOURCES[s].placement.dom_list} == {"messages", "messenger", "linkedin"}


def test_placement_default_is_a_no_op() -> None:
    # A descriptor that declares no placement (the test-only sixth source) opts into nothing, so the
    # placement path treats it as having no complete read.
    sixth = SourceDescriptor(
        id="_fake2",
        label="Fake2",
        url_pattern=r"^https://fake2\.example\.com/$",
        url_example="https://fake2.example.com/",
        multi_account=False,
        fixed_account="_fake2",
        personal=True,
        default_lookback_days=14,
        capabilities=dict.fromkeys(CATALOGUE, "n/a"),
        reasons=dict.fromkeys(CATALOGUE, "test source"),
        recovery=Recovery(0, False, True, False, 0, 0),
        health_cadence_s=600,
    )
    assert sixth.placement.complete_list_read is False
    assert sixth.placement.authoritative_sweep is False
    assert sixth.placement.gone_reason == "gone-at-source"
