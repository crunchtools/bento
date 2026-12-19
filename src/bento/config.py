# SPDX-License-Identifier: AGPL-3.0-or-later
"""Runtime configuration for the Phase-1 pre-drafter.

The deterministic triage core needs no configuration; the pre-drafter does, because
it reaches two outside services -- the Gmail-bearing MCP gateway and a Claude model.
Everything here is loaded from a TOML file plus the environment, never hardcoded
(constitution O1): the gateway URL and token, the mailbox address, the model id and
project all come from host config a deployment overlays, so the public repo names
nothing private (P2/P3). The shipped ``bento.toml`` carries only safe defaults.

Credentials are never read from the TOML file itself. The gateway token comes from
an env var or a file path; the model's Vertex credentials come from Application
Default Credentials the container mounts (``GOOGLE_APPLICATION_CREDENTIALS``).
"""

from __future__ import annotations

import os
import tomllib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


class ConfigError(Exception):
    """A configuration value is missing or contradictory."""


# Cap on threads drafted per pass, so a backlog can never run unbounded.
DEFAULT_MAX_THREADS = 20
# Default per-draft budget for the model's reply.
DEFAULT_MAX_TOKENS = 1024


def _expand(path: str) -> Path:
    return Path(os.path.expanduser(os.path.expandvars(path)))


@dataclass(frozen=True)
class MailConfig:
    """How Bento reaches Gmail. Phase 1 ships only the MCP-gateway backend."""

    backend: str = "mcp"
    # Which env var holds the gateway URL (dev uses the seat's TRENTINA_MCP_URL).
    url_env: str = "TRENTINA_MCP_URL"
    url: str = ""  # an explicit URL overrides url_env when set
    # The gateway bearer credential: an env var first, then a file path. The
    # credential itself is never in the TOML -- only where to read it from.
    credential_env: str = "BENTO_MCP_TOKEN"
    credential_file: str = ""

    def resolve_url(self) -> str:
        url = self.url or os.environ.get(self.url_env, "")
        if not url:
            raise ConfigError(
                f"no MCP gateway URL: set [mail.mcp].url or the ${self.url_env} env var"
            )
        return url

    def resolve_credential(self) -> str:
        if self.credential_env and os.environ.get(self.credential_env):
            raw = os.environ[self.credential_env]
        elif self.credential_file:
            path = _expand(self.credential_file)
            if not path.is_file():
                raise ConfigError(f"credential_file does not exist: {path}")
            raw = path.read_text(encoding="utf-8")
        else:
            raise ConfigError(
                f"no MCP credential: set ${self.credential_env} or [mail.mcp].credential_file"
            )
        raw = raw.strip()
        # Accept either a bare credential or a full "Bearer <credential>" line.
        return raw.split(None, 1)[1].strip() if raw.lower().startswith("bearer ") else raw


@dataclass(frozen=True)
class ModelConfig:
    """Which Claude the agent drafts with, and how to reach it.

    ``vertex`` drives Claude on the user's own Vertex project via Application
    Default Credentials -- no API key. ``anthropic`` is the fallback for a user
    with no Vertex entitlement: an API key read from a file.
    """

    backend: str = "vertex"
    # Per-deployment: which Claude ids a Vertex project exposes is curated, so this
    # is configured, not assumed (DESIGN.md Risk 2). Reachable default on this fleet.
    model: str = "claude-sonnet-4-6"
    vertex_region: str = "global"
    vertex_project: str = ""  # falls back to $ANTHROPIC_VERTEX_PROJECT_ID
    anthropic_api_key_file: str = ""
    max_tokens: int = DEFAULT_MAX_TOKENS

    def resolve_vertex_project(self) -> str:
        project = self.vertex_project or os.environ.get("ANTHROPIC_VERTEX_PROJECT_ID", "")
        if not project:
            raise ConfigError(
                "no Vertex project: set [model].vertex_project or $ANTHROPIC_VERTEX_PROJECT_ID"
            )
        return project

    def resolve_anthropic_key(self) -> str:
        if not self.anthropic_api_key_file:
            raise ConfigError("[model].anthropic_api_key_file is required for backend 'anthropic'")
        path = _expand(self.anthropic_api_key_file)
        if not path.is_file():
            raise ConfigError(f"anthropic_api_key_file does not exist: {path}")
        return path.read_text(encoding="utf-8").strip()


@dataclass(frozen=True)
class Config:
    """The whole pre-drafter configuration."""

    owner_address: str = ""
    # The Gmail search that selects mail to consider. The drafted-label exclusion is
    # added at run time for idempotency, so this is just "what mail is in scope".
    query: str = "in:inbox"
    drafted_label: str = "Bento/Drafted"
    max_threads: int = DEFAULT_MAX_THREADS
    # The deterministic rules that mark a thread as needing a reply. Optional: with
    # no rules the recipient gate alone decides. The public repo ships only the
    # fictional example file (P4); a deployment points this at its private rules.
    rules_file: str = ""
    voice: str = "concise, warm, direct, first person; no corporate throat-clearing"
    mail: MailConfig = field(default_factory=MailConfig)
    model: ModelConfig = field(default_factory=ModelConfig)

    def require_owner(self) -> str:
        if not self.owner_address:
            raise ConfigError("[gmail].address (the mailbox owner) is required")
        return self.owner_address.lower()

    @classmethod
    def load(cls, path: str | os.PathLike[str] | None = None) -> Config:
        """Load config from a TOML file.

        Resolution order for the path: the explicit argument, then ``$BENTO_CONFIG``,
        then ``./bento.toml``. A missing file yields all-defaults (useful for tests).
        """
        chosen = path or os.environ.get("BENTO_CONFIG") or "bento.toml"
        table: dict[str, Any] = {}
        p = _expand(str(chosen))
        if p.is_file():
            with p.open("rb") as fh:
                table = tomllib.load(fh)
        return cls.from_dict(table)

    @classmethod
    def from_dict(cls, table: dict[str, Any]) -> Config:
        gmail = table.get("gmail", {})
        mail_raw = table.get("mail", {})
        mcp_raw = mail_raw.get("mcp", {})
        model_raw = table.get("model", {})
        return cls(
            owner_address=gmail.get("address", ""),
            query=gmail.get("query", "in:inbox"),
            drafted_label=gmail.get("drafted_label", "Bento/Drafted"),
            max_threads=int(gmail.get("max_threads_per_run", DEFAULT_MAX_THREADS)),
            rules_file=table.get("rules", {}).get("file", ""),
            voice=model_raw.get("voice", cls.voice),
            mail=MailConfig(
                backend=mail_raw.get("backend", "mcp"),
                url_env=mcp_raw.get("url_env", "TRENTINA_MCP_URL"),
                url=mcp_raw.get("url", ""),
                credential_env=mcp_raw.get("credential_env", "BENTO_MCP_TOKEN"),
                credential_file=mcp_raw.get("credential_file", ""),
            ),
            model=ModelConfig(
                backend=model_raw.get("backend", "vertex"),
                model=model_raw.get("model", ModelConfig.model),
                vertex_region=model_raw.get("vertex_region", "global"),
                vertex_project=model_raw.get("vertex_project", ""),
                anthropic_api_key_file=model_raw.get("anthropic_api_key_file", ""),
                max_tokens=int(model_raw.get("max_tokens", DEFAULT_MAX_TOKENS)),
            ),
        )
