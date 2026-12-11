# pi-zen

Use the **OpenCode Zen free tier** from [Pi](https://pi.dev) as a normal provider.

Zen's free models are gated on the **TLS fingerprint** of the client: a request
from Node/undici (which Pi uses) or curl gets a quota `429` even when the bytes
are identical, while the same request from Bun gets a `200`. Pi can't call Zen
directly, so this package runs a tiny **Bun shim** on localhost that owns the
HTTPS leg, shapes each request into the accepted agent form, and rides your own
rotating egress lane. Pi talks plain OpenAI chat-completions to the shim.

```
Pi (Node) ──HTTP──▶ 127.0.0.1:8892 (Bun shim) ──HTTPS──▶ opencode.ai
                                      └─ via your rotating egress lane ─┘
```

## What you need

1. **Pi** (`pi` on your `PATH`).
2. **Bun** — the shim runs under Bun because that is the fingerprint the gate
   accepts. Install from <https://bun.sh>. Pi looks in `~/.bun/bin/bun`, the
   Homebrew/`/usr/local` locations, then `PATH`; override with `PI_ZEN_BUN`.
3. **A rotating egress lane** (bring your own). Zen's quota is keyed per source
   IP, so a shared or already-used address returns `429`. Route traffic through
   a proxy that changes your source address often enough to avoid used buckets.
   The tested option is **Route64** (one WireGuard tunnel that binds a fresh
   IPv6 from a delegated `/56` per connection) exposed as a local HTTP proxy.
   Any rotating HTTP proxy works — see [Configuration](#configuration).

   > A plain connection from a home IP will work until that IP's free bucket is
   > used up, then `429`. Rotating egress is what keeps it going.

## Install

From npm (recommended):

```bash
pi install npm:pi-zen-free
```

or straight from git:

```bash
pi install git:github.com/luvcomss/pi-zen-free
```

or, for one run without adding it to settings:

```bash
pi -e npm:pi-zen-free
pi -e git:github.com/luvcomss/pi-zen-free
```

Then in Pi run `/zen models` to list the free models, and pick one with `/model`
(they appear under the **OpenCode Zen (free)** provider).

## Configuration

Set these environment variables before starting Pi (they are inherited by the
shim). All are optional except the lane, which you provide.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PI_ZEN_PROXY` | — | One rotating HTTP proxy URL, e.g. `http://127.0.0.1:50210`. |
| `PI_ZEN_PROXIES` | — | Comma-separated proxy URLs, tried in order. |
| `PI_ZEN_R64_HTTP` | `50210` | Auto-detect the Route64 http-adapter on this port. |
| `PI_ZEN_R64_START` | — | Script to start the lane when it is down (e.g. `~/r64/start.sh`). |
| `PI_ZEN_BUN` | auto | Path to the `bun` binary. |
| `PI_ZEN_PORT` | `8892` | Local shim port. |
| `PI_ZEN_DIR` | package dir | Override where the shim entry (`src/shim.js`) is found. |
| `PI_ZEN_KEEP` | `1` | `0` stops the shared shim when the Pi session ends. |
| `PI_ZEN_DEBUG` | — | `1` logs each upstream attempt to stderr. |

Precedence for the egress lane: `PI_ZEN_PROXY` → `PI_ZEN_PROXIES` → the Route64
convention port (`PI_ZEN_R64_HTTP`) → direct (works only on a fresh IP).

### Route64 (the tested lane)

Route64 gives you a WireGuard tunnel whose delegated `/56` lets one process bind
a different IPv6 source address per connection — 256 fresh addresses from one
tunnel. Expose it as an HTTP proxy and point `PI_ZEN_PROXY` at it:

```bash
export PI_ZEN_PROXY=http://127.0.0.1:50210
export PI_ZEN_R64_START=$HOME/r64/start.sh   # optional: auto-start when down
```

If your adapter runs on the default `50210` you can omit `PI_ZEN_PROXY` entirely;
the shim auto-detects it.

### Any rotating HTTP proxy

If you already have a rotating proxy (a residential/DC pool, a cloud egress
rotator, etc.) just set:

```bash
export PI_ZEN_PROXY=http://user:pass@host:port
```

## How it works

- **Shim (`src/shim.js`)** — a Bun `Bun.serve` OpenAI-compatible endpoint on
  `127.0.0.1:8892` with `/health`, `/v1/models`, `/v1/chat/completions`.
- **Shaping (`src/shape.js`)** — the free tier accepts only agent-shaped
  traffic: `stream: true`, a system prompt that begins with the official
  opencode wording, and a non-empty tool list. Pi's own tools are forwarded
  **verbatim** (renaming them is itself a ban signature); the official tool set
  is only padded in when the caller exposes no recognized tool, marked
  "not available in this session".
- **Identity (`src/identity.js`)** — mints canonical `ses_…` session ids in the
  exact encoding the free tier validates. A refused id is sticky, so the shim
  re-mints on a `429` instead of retrying the dead id.
- **Egress (`src/lanes.js`)** — discovers your proxy pool and rotates on
  failures.

Every Pi tool (built-in and extension/MCP) is passed through unchanged, so the
model can call any of them.

## Notes / limits

- This relies on how Zen's free tier behaves today (2026-12). It may break if
  Zen changes its gate.
- Free-tier quota is per source IP; a single IP runs dry. Rotate.
- Free models are listed from Zen's live catalog and refreshed with `/zen models`.

## License

MIT — see [LICENSE](LICENSE).
