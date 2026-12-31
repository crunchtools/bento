# Deploying Bento's pre-drafter -- dry-run proving phase

This directory holds the deployment contract for running Bento's Phase-1 pre-drafter
(`bento draft`) against a live inbox in **dry-run only**: every 15 minutes it scans
the inbox and logs the reply drafts it *would* write, and writes nothing. It is the
safe proving ground before the first real write.

`--write` is turned on, and the Nagios health check added, only by Josui Prime on
Scott's go. Nothing here enables writing.

Files:

| File | What it is | Where it goes |
|------|------------|---------------|
| `bento-draft.container` | Rootless Quadlet: one dry-run `bento draft` pass | `~/.config/containers/systemd/` on the service user |
| `bento-draft.timer` | Fires the pass every 15 minutes | `~/.config/systemd/user/` (NOT the Quadlet dir -- the generator ignores `.timer` files) |
| `bento.toml.example` | Config overlay example (no private values) | copy to `~/.config/bento/bento.toml`, fill in the private values |
| `../examples/rules.example.yaml` | The shipped example rules (carries the no-reply -> @FYI rule) | the private host rules go in `~/.config/bento/rules.yaml` |
| `bento-tls-pull` | Pulls the web UI's WireGuard certificate from its issuing host | `~/.local/bin/bento-tls-pull` |
| `bento-tls-pull.service`, `.timer` | Runs the pull daily | `~/.config/systemd/user/` |

## 1. The gateway `bento` profile  (Prime approves and applies)

Bento reaches the work mailbox through a dedicated Trentina gateway profile, `bento`,
on the deployment's gateway. Its endpoint is then
`http://<gateway-host>:8019/gateway/bento/mcp` -- the URL the overlay points at. The
real private host:port is host-only config; it is not committed here.

**Any profile or permission change goes to Prime for approval before it is live.**
This section is the requirement, not a live edit: Prime applies it to the gateway's
profile configuration.

Required shape:

- **Account:** the `gws-work` connector (the owner's Red Hat Google Workspace), so
  Bento's unprefixed Gmail tool calls read the owner's work mailbox.
- **Least-scope tool allowlist** -- exactly the Gmail tools Bento calls, nothing more:
  - `search_gmail_messages`            (search the inbox and sent mail)
  - `get_gmail_messages_content_batch` (read message bodies)
  - `list_gmail_labels`                (resolve the `Bento/Drafted` label id)
  - `manage_gmail_label`               (create `Bento/Drafted` -- write path only)
  - `modify_gmail_message_labels`      (tag a drafted thread -- write path only)
  - `draft_gmail_message`              (create the reply draft -- write path only)
  - **No `send_gmail_message`. No delete of any kind.**
  A pure dry run exercises only the two read tools; the write-path tools are in the
  profile so Prime can flip `--write` later without re-approving scope.
- **`defense.provider`: `vertex`.**
- **Bearer token:** its own, generated into OpenBao and delivered to the host as a
  file by srv-secrets. The container mounts that file; the overlay's
  `[mail.mcp].credential_file` points at it. The token never appears in config, env,
  or this repo.

Illustrative block (adapt to the live `profiles.yaml` schema -- Prime owns the exact
keys):

```yaml
bento:
  account: gws-work
  defense:
    provider: vertex
  tools:
    allow:
      - search_gmail_messages
      - get_gmail_messages_content_batch
      - list_gmail_labels
      - manage_gmail_label
      - modify_gmail_message_labels
      - draft_gmail_message
    # no send_gmail_message, no *_delete
  auth:
    bearer_token_file: <srv-secrets-delivered path>   # sourced from OpenBao
```

## 2. The config overlay  (host file, not committed)

Copy `bento.toml.example` to `~/.config/bento/bento.toml` and set the private values:

- `[gmail].address` = the owner's work mailbox
- `[rules].file` = `/etc/bento/rules.yaml`
- `[mail.mcp].url` = the real bento endpoint (the gateway's private host:port)

The rest of the overlay is already deployment-correct:
`allow_insecure_private = true` (plain HTTP on the gateway's private address),
`credential_file = "/run/secrets/bento-mcp-token"`, model `claude-sonnet-4-6`, region
`global`.

Put the private deterministic rules in `~/.config/bento/rules.yaml` (real senders,
customer domains, internal lists). Start from `../examples/rules.example.yaml`, which
already includes the no-reply -> `@FYI` rule (`no-reply-notices`), and keep the owner's
rules there -- never in the repo (P2/P3/P4).

## 3. Install the quadlet and timer

The Quadlet (`.container`) goes in `~/.config/containers/systemd/`, which only the
Quadlet generator reads; the plain systemd `.timer` goes in `~/.config/systemd/user/`.
(A `.timer` dropped in the Quadlet directory is ignored and never fires.)

```bash
mkdir -p ~/.config/containers/systemd ~/.config/systemd/user ~/.config/bento
cp deploy/bento-draft.container ~/.config/containers/systemd/
cp deploy/bento-draft.timer    ~/.config/systemd/user/
# pin the digest in the .container first (see below), place the overlay + rules,
# and ensure srv-secrets has delivered the token file.
systemctl --user daemon-reload
systemctl --user enable --now bento-draft.timer
```

Pin the image digest in `bento-draft.container` before enabling: resolve the
published 0.2.0 digest (quay is authenticated; use the pull secret) and set
`Image=quay.io/crunchtools/bento:0.2.0@sha256:<DIGEST>`.

The service runs as a rootless user unit, so the user needs lingering enabled
(`loginctl enable-linger <user>`) for the timer to fire while logged out.

## 4. Prove it (one dry-run cycle)

```bash
# Force one pass now instead of waiting for the timer:
systemctl --user start bento-draft.service
journalctl --user -u bento-draft.service -n 200 --no-pager
```

A healthy dry-run cycle shows:

- the summary line `bento draft: N considered | M would-draft, K skipped | 0 errors [dry-run]`;
- `skip  [<thread>] (awaiting-them: latest message is the owner's)` for every thread
  where Scott sent the last message -- no draft is proposed for those;
- `would-draft [<thread>] (...)` lines for threads genuinely awaiting his reply;
- **no draft written and nothing sent** -- confirm the mailbox has no new Gmail draft
  and the `Bento/Drafted` label was not created or applied.

The default dry-run log is metadata only -- thread id, the skip/draft reason, and
counts (constitution K8) -- which is exactly what proves the cycle; verify "nothing
written" against the mailbox itself, not the log. Do not route mail content to the
shared journal: the full would-draft preview (`-v`) exists for an operator inspecting
one thread on a private terminal, never as a journald default, since the journal
persists and is readable beyond the owner.

Once the cycle is clean, Prime adds the Nagios check and flips `--write` on Scott's go.

## 5. HTTPS over WireGuard

Chrome installs Bento as an app only from a secure context, so the web UI is served
over HTTPS on port 8765 under a WireGuard-only name: a DNS-only Cloudflare A record
to the host's WireGuard address, so it resolves anywhere but answers only on the VPN.
The real name and hosts are host-only config, not committed here.

- **Issue and renew (the issuing host):** `bento-wg-cert-renew.timer` runs certbot
  DNS-01 against Cloudflare twice a week, the same pattern as the Desk's and
  OpenBao's WireGuard names.
- **Deliver (the Bento host):** `bento-tls-pull.timer` copies the pair over SSH daily
  and refuses a pair that does not match or is within 14 days of expiry. The
  certificate, which is public, goes to `~/.config/bento/tls/fullchain.pem`. The
  private key never touches disk: the pull writes it to OpenBao at kv
  `<prefix>/bento/tls-privkey.pem` with the `<prefix>-bento-tls-cert` AppRole (a
  policy of create/update/read on that one path), then restarts `srv-secrets@bento`,
  which delivers it to tmpfs at `%t/srv-secrets/bento/tls-privkey.pem`. It restarts
  `bento.service` when the pair changed and the unit is running or failed
  (`BENTO_TLS_UNIT` overrides the unit name), retrying a restart that failed.

```bash
# the host config repo tracks the installed copy; ~/.local/bin links to it
cp deploy/bento-tls-pull ~/.srv/bento/ && ln -sfn ~/.srv/bento/bento-tls-pull ~/.local/bin/
cp deploy/bento-tls-pull.service deploy/bento-tls-pull.timer ~/.config/systemd/user/
printf 'BENTO_TLS_NAME=<name>\nBENTO_TLS_SOURCE=<ssh alias>\n' > ~/.config/bento/tls-pull.env
systemctl --user daemon-reload
systemctl --user enable --now bento-tls-pull.timer
systemctl --user start bento-tls-pull.service   # first pull now
```

The web UI container mounts the directory and points the server at it (Prime applies
this to the live quadlet):

```ini
[Unit]
# srv-secrets@ removes and recreates its directory on restart, so the container
# must restart with it or it keeps the old, deleted directory.
Requires=srv-secrets@bento.service
After=srv-secrets@bento.service

[Container]
Volume=%h/.config/bento/tls:/etc/bento/tls:ro,Z
Volume=%t/srv-secrets/bento:/run/secrets/bento:ro,Z
Environment=BENTO_TLS_CERT=/etc/bento/tls/fullchain.pem
Environment=BENTO_TLS_KEY=/run/secrets/bento/tls-privkey.pem
```

Apache, inside the container, reads the pair and answers HTTPS on 8443 with HTTP/2. It
passes requests to Bento on the container's loopback; nothing else on the host changes.
Check it with `curl --http2 -sS -o /dev/null -w '%{http_version}\n' https://<name>:8765/`,
which prints `2`.

Both are directory mounts, never file mounts: a file bind pins the old inode after
a renewal replaces the file.

Serve `fullchain.pem` whole: the leaf alone fails verification on clients that do
not already hold the Let's Encrypt intermediate.
