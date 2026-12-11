# Changelog

## [0.1.0] - 2026-12-11

Initial release.

- Pi provider **OpenCode Zen (free)** backed by a local Bun shim that owns the
  HTTPS leg (Zen's free tier gates on the TLS fingerprint, so Node can't call it
  directly).
- Gate shaping: forces `stream: true`, leads the system prompt with the official
  opencode wording, forwards Pi's tools verbatim, and pads the official tool set
  only when the caller exposes no recognized tool.
- Canonical `ses_…` session minting with fresh-session remint on a quota refusal
  (a refused id is sticky upstream).
- Bring-your-own rotating egress lane: `PI_ZEN_PROXY` / `PI_ZEN_PROXIES`, or
  Route64 auto-detect on its convention port, with optional `PI_ZEN_R64_START`.
- Shared singleton shim with an atomic spawn lock and pidfile, so multiple Pi
  contexts reuse one shim instead of racing for the port.
- `/zen` command: `status`, `restart`, `stop`, `models`.
- Live free-model catalog via `refreshModels`.
