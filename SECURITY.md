# Security

## What is sensitive in this project

| item | where it lives | in this repo? |
|---|---|---|
| Google OAuth refresh token | Windows Credential Manager (`gemini:antigravity`) + `~/.gemini/antigravity-direct/token.json` | **no** |
| Google access tokens | same, short-lived | **no** |
| Local API keys (`agy_…`) | `~/.gemini/antigravity-direct/apikeys.json` | **no** |
| Account pool refresh tokens | `~/.gemini/antigravity-direct/accounts.json` | **no** |
| ChatGPT / Codex OAuth pair | `~/.codex/auth.json` | **no** |
| OpenCode service password | `~/.local/state/opencode/service.json` | **no** |
| Local CA + leaf keys | `mitm/*.key` | **no** (gitignored) |
| Captured traffic | `mitm/dumps/` | **no** (gitignored — contains live bearer tokens) |

`.gitignore` covers every path above. If you fork this and capture your own
traffic, keep `mitm/dumps/` out of the repository.

## If a token leaks

**Google:**

1. Revoke it: <https://myaccount.google.com/permissions> — remove the Antigravity
   grant, then sign in again from the client you use.
2. Delete `~/.gemini/antigravity-direct/token.json` and `apikeys.json`.
3. Rotate every local API key from the app's **API** tab.

A refresh token grants quota usage on your account only; it cannot read your
mail, files or Drive (the granted scopes are `aicode`, `cclog`,
`cloud-platform`, `openid`).

**ChatGPT / Codex:** sign out of Codex, which revokes the refresh token, then sign
in again. The `auth.json` file holds an access token and a refresh token as plain
JSON — anything running as your Windows user can read it. That is Codex's storage
choice, not this repo's, but it belongs on this page.

**OpenCode:** the local service password in `service.json` gates a loopback HTTP
API. Quit OpenCode, delete the file, and it is regenerated on next launch.

## What this project does not do

- no forged client telemetry, no analytics replay
- no traffic to anything except the endpoints the official clients already use
  (`cloudcode-pa`, `chatgpt.com/backend-api/codex`, the local OpenCode service)
- no attempts against Google infrastructure, no filter circumvention, no
  credential stuffing
- no listening on a public interface by default (`127.0.0.1`, key-gated)
- no writing to any of the credential files above; every one is read-only to this
  repo

## Reporting

Open an issue without secrets in it. If the report itself needs a token to
reproduce, redact it first — the maintainers do not need a working credential to
read a bug.
