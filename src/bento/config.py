# SPDX-License-Identifier: AGPL-3.0-or-later
"""Runtime configuration for the Phase-1 pre-drafter.

The deterministic triage core needs no configuration; the pre-drafter does, because
it reaches two outside services -- the Gmail-bearing MCP gateway and a Claude model.
Everything here is loaded from a TOML file plus the environment, never hardcoded
(constitution O1): the gateway URL and token, the mailbox address, the model id and
project all come from host config a deployment overlays, so the public repo names
nothing private (P2/P3). The shipped ``bento.toml`` carries only safe defaults.

Credentials are never read from the TOML file itself. The gateway token is read from
a file (constitution P1: secrets reach a service as files, never as env values); the
model's Vertex credentials come from Application Default Credentials the container
mounts (``GOOGLE_APPLICATION_CREDENTIALS``).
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


def _read_secret_file(path_str: str, *, what: str) -> str:
    """Read and strip a secret from a file path (P1: secrets reach us as files)."""
    path = _expand(path_str)
    if not path.is_file():
        raise ConfigError(f"{what} does not exist: {path}")
    return path.read_text(encoding="utf-8").strip()


def _require_value_or_env(explicit: str, env_var: str, *, missing: str) -> str:
    """The explicit value if set, else ``$env_var``; raises ``ConfigError(missing)`` if
    neither is set."""
    value = explicit or os.environ.get(env_var, "")
    if not value:
        raise ConfigError(missing)
    return value


@dataclass(frozen=True)
class MailConfig:
    """How Bento reaches Gmail. Phase 1 ships only the MCP-gateway backend."""

    backend: str = "mcp"
    # Which env var holds the gateway URL (dev uses the seat's TRENTINA_MCP_URL).
    url_env: str = "TRENTINA_MCP_URL"
    url: str = ""  # an explicit URL overrides url_env when set
    # The gateway bearer credential is read from a FILE, never from the TOML or an
    # environment listing (constitution P1: secrets reach a service as files, not as
    # env values). The file's path comes from the TOML ``credential_file`` or, if
    # unset, from ``$BENTO_MCP_TOKEN_FILE`` -- only the location lives here, never
    # the token itself.
    credential_file: str = ""
    credential_file_env: str = "BENTO_MCP_TOKEN_FILE"
    # The bearer token must travel over HTTPS. A dev gateway on loopback or a private
    # (RFC1918) address may speak plain HTTP, but only when this is explicitly set.
    allow_insecure_private: bool = False

    def resolve_url(self) -> str:
        """The gateway URL: the explicit ``url`` if set, else ``$url_env``. Raises
        ``ConfigError`` if neither is set."""
        return _require_value_or_env(
            self.url,
            self.url_env,
            missing=f"no MCP gateway URL: set [mail.mcp].url or the ${self.url_env} env var",
        )

    def resolve_credential(self) -> str:
        """Read the gateway bearer token from its file (P1: secrets as files).

        The path is ``credential_file`` or, if unset, ``$BENTO_MCP_TOKEN_FILE``. A
        leading ``Bearer `` in the file is tolerated and stripped. Raises
        ``ConfigError`` if no path is configured or the file does not exist.
        """
        path_str = _require_value_or_env(
            self.credential_file,
            self.credential_file_env,
            missing=(
                f"no MCP credential: set [mail.mcp].credential_file or ${self.credential_file_env}"
            ),
        )
        raw = _read_secret_file(path_str, what="credential file")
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
        """The Vertex project: the explicit ``vertex_project`` if set, else
        ``$ANTHROPIC_VERTEX_PROJECT_ID``. Raises ``ConfigError`` if neither is set."""
        return _require_value_or_env(
            self.vertex_project,
            "ANTHROPIC_VERTEX_PROJECT_ID",
            missing="no Vertex project: set [model].vertex_project or $ANTHROPIC_VERTEX_PROJECT_ID",
        )

    def resolve_anthropic_key(self) -> str:
        """The Anthropic API key read from ``anthropic_api_key_file``. Raises
        ``ConfigError`` if the file is not configured or does not exist."""
        if not self.anthropic_api_key_file:
            raise ConfigError("[model].anthropic_api_key_file is required for backend 'anthropic'")
        return _read_secret_file(self.anthropic_api_key_file, what="anthropic_api_key_file")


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
        """The mailbox owner address, lower-cased. Raises ``ConfigError`` if it is unset."""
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
        """Build a Config from a parsed TOML table.

        Reads the ``[gmail]``, ``[rules]``, ``[mail]``/``[mail.mcp]`` and ``[model]``
        sections. Every key is optional and any omitted value falls back to the
        corresponding dataclass default, so an empty table yields an all-default
        Config. Integer fields (``max_threads_per_run``, ``max_tokens``) are coerced
        with ``int`` and raise ``ValueError`` on a non-numeric value. Credentials are
        never read here -- only the file locations that ``resolve_*`` later read from.
        """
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
                credential_file=mcp_raw.get("credential_file", ""),
                credential_file_env=mcp_raw.get("credential_file_env", "BENTO_MCP_TOKEN_FILE"),
                allow_insecure_private=bool(mcp_raw.get("allow_insecure_private", False)),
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
