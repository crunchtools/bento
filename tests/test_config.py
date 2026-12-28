# SPDX-License-Identifier: AGPL-3.0-or-later
import pytest

from bento.config import DEFAULT_PORT, Config, ConfigError, MailConfig, ModelConfig, ServerConfig


def test_from_dict_maps_every_section():
    cfg = Config.from_dict(
        {
            "gmail": {
                "address": "Me@Example.com",
                "query": "in:inbox newer_than:7d",
                "drafted_label": "Bento/Drafted",
                "max_threads_per_run": 5,
            },
            "rules": {"file": "/etc/bento/rules.yaml"},
            "mail": {
                "backend": "mcp",
                "mcp": {
                    "url_env": "MY_URL",
                    "credential_file": "/cred",
                    "credential_file_env": "MY_CRED_FILE",
                    "allow_insecure_private": True,
                },
            },
            "model": {
                "backend": "anthropic",
                "model": "claude-x",
                "vertex_region": "us-east5",
                "vertex_project": "proj-1",
                "anthropic_api_key_file": "/k",
                "max_tokens": 2048,
                "voice": "terse",
            },
        }
    )
    assert cfg.owner_address == "Me@Example.com"
    assert cfg.query == "in:inbox newer_than:7d"
    assert cfg.max_threads == 5
    assert cfg.rules_file == "/etc/bento/rules.yaml"
    assert cfg.mail.url_env == "MY_URL"
    assert cfg.mail.credential_file == "/cred"
    assert cfg.mail.credential_file_env == "MY_CRED_FILE"
    assert cfg.mail.allow_insecure_private is True
    assert cfg.model.backend == "anthropic"
    assert cfg.model.model == "claude-x"
    assert cfg.model.max_tokens == 2048
    assert cfg.voice == "terse"


def test_from_dict_defaults_on_empty():
    cfg = Config.from_dict({})
    assert cfg.query == "in:inbox"
    assert cfg.drafted_label == "Bento/Drafted"
    assert cfg.mail.backend == "mcp"
    assert cfg.model.backend == "vertex"
    assert cfg.model.vertex_region == "global"


def test_require_owner_lowercases_and_raises():
    assert Config.from_dict({"gmail": {"address": "Scott@Example.COM"}}).require_owner() == ("scott@example.com")
    with pytest.raises(ConfigError):
        Config.from_dict({}).require_owner()


def test_resolve_url_prefers_explicit_then_env(monkeypatch):
    monkeypatch.delenv("TRENTINA_MCP_URL", raising=False)
    assert MailConfig(url="http://explicit").resolve_url() == "http://explicit"

    monkeypatch.setenv("GW_URL", "http://from-env")
    assert MailConfig(url_env="GW_URL").resolve_url() == "http://from-env"


def test_resolve_url_raises_when_absent(monkeypatch):
    monkeypatch.delenv("TRENTINA_MCP_URL", raising=False)
    with pytest.raises(ConfigError):
        MailConfig().resolve_url()


def test_resolve_credential_from_file_strips_bearer(monkeypatch, tmp_path):
    monkeypatch.delenv("BENTO_MCP_TOKEN_FILE", raising=False)
    f = tmp_path / "cred"
    f.write_text("Bearer trt_abc123\n")
    assert MailConfig(credential_file=str(f)).resolve_credential() == "trt_abc123"


def test_resolve_credential_from_file_bare(monkeypatch, tmp_path):
    monkeypatch.delenv("BENTO_MCP_TOKEN_FILE", raising=False)
    f = tmp_path / "cred"
    f.write_text("  plain_value  ")
    assert MailConfig(credential_file=str(f)).resolve_credential() == "plain_value"


def test_resolve_credential_path_from_env_file(monkeypatch, tmp_path):
    # With no explicit credential_file, the path is read from $BENTO_MCP_TOKEN_FILE.
    f = tmp_path / "cred"
    f.write_text("env_pathed_token\n")
    monkeypatch.setenv("BENTO_MCP_TOKEN_FILE", str(f))
    assert MailConfig().resolve_credential() == "env_pathed_token"


def test_resolve_credential_raises_without_path(monkeypatch):
    monkeypatch.delenv("BENTO_MCP_TOKEN_FILE", raising=False)
    with pytest.raises(ConfigError):
        MailConfig(credential_file="").resolve_credential()


def test_resolve_credential_raises_when_file_missing(monkeypatch, tmp_path):
    monkeypatch.delenv("BENTO_MCP_TOKEN_FILE", raising=False)
    with pytest.raises(ConfigError):
        MailConfig(credential_file=str(tmp_path / "nope")).resolve_credential()


def test_resolve_vertex_project_env_fallback(monkeypatch):
    monkeypatch.setenv("ANTHROPIC_VERTEX_PROJECT_ID", "env-proj")
    assert ModelConfig().resolve_vertex_project() == "env-proj"
    assert ModelConfig(vertex_project="explicit").resolve_vertex_project() == "explicit"


def test_resolve_vertex_project_raises(monkeypatch):
    monkeypatch.delenv("ANTHROPIC_VERTEX_PROJECT_ID", raising=False)
    with pytest.raises(ConfigError):
        ModelConfig().resolve_vertex_project()


def test_resolve_anthropic_key(tmp_path):
    f = tmp_path / "key"
    f.write_text("sk-ant-xyz\n")
    assert ModelConfig(anthropic_api_key_file=str(f)).resolve_anthropic_key() == "sk-ant-xyz"
    with pytest.raises(ConfigError):
        ModelConfig().resolve_anthropic_key()


def test_resolve_port_from_env(monkeypatch):
    monkeypatch.setenv("BENTO_PORT", "9000")
    assert ServerConfig().resolve_port() == 9000


def test_resolve_port_default_when_unset(monkeypatch):
    monkeypatch.delenv("BENTO_PORT", raising=False)
    assert ServerConfig().resolve_port() == DEFAULT_PORT


def test_resolve_port_non_integer_raises_config_error(monkeypatch):
    monkeypatch.setenv("BENTO_PORT", "not-a-port")
    with pytest.raises(ConfigError) as exc:
        ServerConfig().resolve_port()
    assert "BENTO_PORT" in str(exc.value)


def test_resolve_port_out_of_range_raises_config_error(monkeypatch):
    monkeypatch.setenv("BENTO_PORT", "70000")
    with pytest.raises(ConfigError) as exc:
        ServerConfig().resolve_port()
    assert "BENTO_PORT" in str(exc.value)


def test_resolve_port_configured_wins_over_env(monkeypatch):
    monkeypatch.setenv("BENTO_PORT", "9000")
    assert ServerConfig(port=4321).resolve_port() == 4321
