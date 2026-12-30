# SPDX-License-Identifier: AGPL-3.0-or-later
"""Parsing of the search-query mini-language into FTS and column filters."""

from __future__ import annotations

from typing import Any

from ._constants import _MAX_DAY, _MAX_MONTH, _SEARCH_DATE_RE, _SEARCH_TOKEN_RE, _SLACK_ARCHIVES_RE


def _fts_phrase(value: str) -> str:
    """One value as an FTS5 phrase literal: wrapped in double quotes (internal quotes doubled) so
    its contents are matched verbatim and never parsed as FTS operators."""
    return '"' + value.replace('"', '""') + '"'


def _search_date(value: str) -> str:
    """A before:/after: value (YYYY/MM/DD or YYYY-MM-DD) as an ISO date, or "" if unparseable."""
    m = _SEARCH_DATE_RE.match(value)
    if not m:
        return ""
    y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
    if not (1 <= mo <= _MAX_MONTH and 1 <= d <= _MAX_DAY):
        return ""
    return f"{y:04d}-{mo:02d}-{d:02d}"


def _slack_cid_from_permalink(permalink: str) -> str:
    """The channel id out of a Slack message permalink (``…/archives/<CID>/p<ts>``), or "" if absent.
    Used to re-home group-DM rows an older extension split under their own ts (see the #27 migration)."""
    m = _SLACK_ARCHIVES_RE.search(permalink or "")
    return m.group(1) if m else ""


def parse_search_query(q: str) -> dict[str, Any]:  # noqa: C901, PLR0912, PLR0915 -- search-query parser: one branch per supported operator
    """Parse a Gmail-style query into an FTS match string plus structured filters. Operators:
    from:/to:/subject: (text, FTS column-scoped), label: (path substring), is:unread|read|starred,
    in:inbox|anywhere, has:attachment, before:/after: (YYYY/MM/DD), account:redhat|personal|slack|messages,
    and "quoted phrases". An unknown operator is treated as plain text (Gmail's behaviour)."""
    fts_parts: list[str] = []
    out: dict[str, Any] = {
        "is_unread": None,
        "is_starred": None,
        "inbox": None,
        "has_attachment": False,
        "before": "",
        "after": "",
        "account_scope": "",
        "labels": [],
    }
    for m in _SEARCH_TOKEN_RE.finditer(q or ""):
        quoted = m.group(2) is not None
        op = (m.group(1) if quoted else m.group(3)) or ""
        val = m.group(2) if quoted else m.group(4)
        if val is None or val == "":
            continue
        op = op.lower()
        if op in ("from", "to", "subject"):
            cols = {"from": "from_name from_address", "to": "to_line", "subject": "subject"}[op]
            fts_parts.append("{" + cols + "}:" + _fts_phrase(val))
            continue
        if op == "is":
            match val.lower():
                case "unread":
                    out["is_unread"] = True
                case "read":
                    out["is_unread"] = False
                case "starred":
                    out["is_starred"] = True
                case "unstarred" | "nostar":
                    out["is_starred"] = False
                case _:
                    fts_parts.append(_fts_phrase(val))
            continue
        if op == "in":
            v = val.lower()
            if v == "inbox":
                out["inbox"] = True
            elif v in ("anywhere", "all", "allmail"):
                out["inbox"] = None
            else:
                fts_parts.append(_fts_phrase(val))
            continue
        if op == "has":
            if val.lower() in ("attachment", "attachments", "file"):
                out["has_attachment"] = True
            else:
                fts_parts.append(_fts_phrase(val))
            continue
        if op in ("before", "after"):
            iso = _search_date(val)
            if iso:
                out[op] = iso
            else:
                fts_parts.append(_fts_phrase(val))
            continue
        if op == "account":
            v = val.lower()
            if v in ("redhat", "personal", "slack", "messages", "messenger", "linkedin"):
                out["account_scope"] = v
            else:
                fts_parts.append(_fts_phrase(val))
            continue
        if op == "label":
            out["labels"].append(val.lower())
            continue
        # Bare term, quoted phrase, or unknown operator -> plain FTS text (unknown op dropped).
        fts_parts.append(_fts_phrase(val))
    out["fts_match"] = " ".join(fts_parts)
    out["empty"] = not fts_parts and not any(
        (
            out["is_unread"] is not None,
            out["is_starred"] is not None,
            out["inbox"] is not None,
            out["has_attachment"],
            out["before"],
            out["after"],
            out["account_scope"],
            out["labels"],
        )
    )
    return out
