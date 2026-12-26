# SPDX-License-Identifier: AGPL-3.0-or-later
"""Guards on the committed dry-run deployment manifests (deploy/).

These assert the shipped Quadlet/timer and the config overlay example stay a dry run:
the container invokes ``bento draft`` with no ``--write``, the timer drives it every 15
minutes against the generated service, and the public example names nothing private.
A change that silently enabled writes, broke the schedule, or leaked a real address or
host into the public repo would fail here rather than only at the gatehouse.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from bento.config import Config

DEPLOY = Path(__file__).resolve().parent.parent / "deploy"
CONTAINER = DEPLOY / "bento-draft.container"
TIMER = DEPLOY / "bento-draft.timer"
OVERLAY = DEPLOY / "bento.toml.example"


def _exec_line(text: str) -> str:
    for line in text.splitlines():
        if line.startswith("Exec="):
            return line[len("Exec=") :].strip()
    raise AssertionError("no Exec= line in the container unit")


def test_container_runs_draft_in_dry_run():
    text = CONTAINER.read_text(encoding="utf-8")
    exec_args = _exec_line(text)
    assert exec_args.split()[0] == "draft", "the unit must run the `draft` subcommand"
    assert "--write" not in exec_args, "the dry-run proving unit must never pass --write"
    assert "Type=oneshot" in text, "a timer-driven pass should be oneshot"
    assert "/etc/bento/bento.toml" in text, "the overlay must be mounted into the container"
    assert "quay.io/crunchtools/bento" in text, "the image must be the published bento image"


def test_timer_drives_the_service_every_15_minutes():
    text = TIMER.read_text(encoding="utf-8")
    assert "OnUnitActiveSec=15min" in text, "the proving timer must fire every 15 minutes"
    assert "Unit=bento-draft.service" in text, "the timer must drive the generated service"
    assert "WantedBy=timers.target" in text, "the timer needs an install target to enable"


def test_overlay_example_parses_and_is_dry_run():
    cfg = Config.load(OVERLAY)
    assert cfg.mail.backend == "mcp"
    assert cfg.mail.allow_insecure_private is True
    assert cfg.model.model == "claude-sonnet-4-6"
    assert cfg.model.vertex_region == "global"
    # The overlay must point at the dedicated bento gateway profile endpoint.
    assert cfg.mail.resolve_url().endswith("/gateway/bento/mcp")
    # The public example must carry no mailbox owner or private rules path (P2/P3/P4).
    assert cfg.owner_address == ""
    assert cfg.rules_file == ""


def test_token_is_mounted_read_only_where_the_overlay_reads_it():
    """The gateway token must be mounted read-only at exactly the in-container path the
    overlay's credential_file points at, so the dry-run pass can actually read it."""
    cred_path = Config.load(OVERLAY).mail.credential_file
    assert cred_path, "the overlay must configure a credential_file"
    volumes = [
        line[len("Volume=") :].strip()
        for line in CONTAINER.read_text(encoding="utf-8").splitlines()
        if line.startswith("Volume=")
    ]
    token_mounts = [v for v in volumes if f":{cred_path}:" in v]
    assert token_mounts, f"no volume mounts the token at {cred_path}"
    assert all("ro" in v.split(":")[-1].split(",") for v in token_mounts), (
        "the token must be mounted read-only"
    )


def _env(text: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for line in text.splitlines():
        if line.startswith("Environment="):
            key, _, value = line[len("Environment=") :].strip().partition("=")
            out[key] = value
    return out


def test_container_wires_the_runtime_critical_mounts():
    """The rules, the ADC and the Vertex project must all be wired, or a pass that
    parses fine still fails to load rules or authenticate to the model."""
    text = CONTAINER.read_text(encoding="utf-8")
    volumes = [
        line[len("Volume=") :].strip() for line in text.splitlines() if line.startswith("Volume=")
    ]
    env = _env(text)

    # The private rules are mounted read-only where the overlay example points.
    rules_file = "/etc/bento/rules.yaml"
    rules_mounts = [v for v in volumes if f":{rules_file}:" in v]
    assert rules_mounts, "the private rules must be mounted into the container"
    assert all("ro" in v.split(":")[-1].split(",") for v in rules_mounts)

    # The Vertex ADC is mounted read-only at exactly the path the env var names.
    adc_path = env.get("GOOGLE_APPLICATION_CREDENTIALS")
    assert adc_path, "GOOGLE_APPLICATION_CREDENTIALS must be set for the drafter"
    adc_mounts = [v for v in volumes if f":{adc_path}:" in v]
    assert adc_mounts, f"the ADC must be mounted at {adc_path}"
    assert all("ro" in v.split(":")[-1].split(",") for v in adc_mounts)

    # The Vertex project the model runs in must be provided.
    assert "ANTHROPIC_VERTEX_PROJECT_ID" in env


@pytest.mark.parametrize(
    "path",
    [
        CONTAINER,
        TIMER,
        OVERLAY,
        DEPLOY / "README.md",
        DEPLOY / "bento-tls-pull",
        DEPLOY / "bento-tls-pull.service",
        DEPLOY / "bento-tls-pull.timer",
    ],
)
def test_committed_deploy_files_name_nothing_private(path: Path):
    text = path.read_text(encoding="utf-8")
    # A real work address, the gateway's real private IP, or the internal host name must
    # never be committed here; they are host-only config (constitution P2/P3).
    assert "smccarty@redhat.com" not in text
    assert "10.89.0.55" not in text
    assert "dolza" not in text.lower()
