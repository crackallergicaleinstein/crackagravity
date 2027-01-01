# crackagravity

**crackagravity solves the quota problem. Your coding app's limits, but for other works.**

You have coding clients sitting on this machine, and every one of them burns your
quota on its own harness before your question lands. Antigravity spends 16.5k
tokens introducing itself. OpenCode spends ~7.6k. Codex spends ~37k characters
across four `developer` messages, then asks the model to be a good colleague for
another few thousand tokens.

This repo takes the same quotas, the same models, the same backends — and strips
every last bit of that client-side scaffolding out of the request. All three, one
port, one key.

No harness prompt. No 14-tool roster. No "Proctor" rater sniffing your tool calls.
No 235 MB process spawned per turn. No four-message preamble telling the model who
it is. No hub. Just one HTTPS POST with your actual message in it.

![api tab](docs/images/api.png)

---

## The actual point: you're paying twice

Nobody's problem here is "tokens are interesting". The problem is the invoice.

Claude Opus, Sonnet, Gemini Pro through an API cost real money per million
tokens. Meanwhile the subscriptions already sitting on your machine cover those
same models — and depending on region, student plans and whatever promo is
running, those subscriptions are **free, a couple of bucks, or bundled with a
carrier**. Want to use them from Cline, aider or your own script? Buy API
credits, or upgrade the "big plan". Like a peasant.

It is worse than that, because you are paying twice: once for the subscription,
and again for the privilege of your own quota being spent on the client's
self-introduction. Antigravity, OpenCode and Codex each spend your allowance
before your message is even read.

And the part nobody says out loud: the quota is **per account, per month**. Fresh
signup, fresh promo, all the modern models again for another thirty days. Whether
that is against Google's terms is between you and Google; accounts get flagged,
that's the cost of doing business. The repo doesn't do account rotation for you —
it just stops wasting the quota you got.

This repo says no. Same models, same endpoints, **your already-paid quota**,
exposed as a normal OpenAI + Claude compatible API on localhost. If you already
pay for the subscriptions, the marginal cost of a request is **zero**.

The 21,830-token number below is the *reason it felt broken*: the stock client
poured your quota into its own scaffolding, so even "free" ran out after a
handful of questions. Strip that and the same money covers a hundred times more
work — and the same subtraction applies to the other two clients.

## Three clients, three harnesses, one trick

Every one of them does the same thing: build a big preamble, send it as part of
your turn, and bill you for it. The shapes differ, the grift is identical.

### Antigravity — 21,830 prompt tokens for `agy -p "hi"`

| what the stock client sends | what it costs you |
|---|---|
| `request.systemInstruction` — 65,891 characters of vendor prompt | ~16,500 tokens |
| `request.tools` — 14 tool declarations you never asked for | ~5,000 tokens |
| a whole second request (`agent_monitoring`) to a "safety rater" per tool call | 2,704 tokens |
| one 235 MB `agy.exe` process, per turn | ~7 seconds of your life |

This repo sends **6–38 prompt tokens** for the same answer.

### OpenCode — ~7.6k tokens of harness before your message

| what the stock client sends | what it costs you |
|---|---|
| its agent harness prompt | ~30,500 characters ≈ 7.6k tokens |
| every loaded `AGENTS.md`, as `role: system` | whatever your repo weighs |
| the full tool schema | ~13,600 characters |

Measured on a 4,000-character system message with a one-word reply:

| request | prompt tokens |
|---|---:|
| OpenCode's normal path | **4,019** |
| through this repo | **18** |

### ChatGPT / Codex — ~37k characters across four developer messages

Captured from a real `POST /backend-api/codex/responses`:

| what the stock client sends | size |
|---|---:|
| harness prompt ("You are Codex, an agent based on…") | 29,439 chars |
| skills roster | 5,411 chars |
| multi-agent role | 2,160 chars |
| delegation policy | 271 chars |
| plus the project's `AGENTS.md` as a `user` item | repo-dependent |

Measured on the same prompt, with and without a 19,000-character
`system` + `developer` prefix:

| request | prompt tokens |
|---|---:|
| prefix + `user` | **12** |
| `user` only | **12** |

Same number both ways, so the preamble is genuinely gone rather than ignored
downstream.

All of that lives in the **client**. That's the whole trick, and it took reading
three binaries to see it. Stripping it isn't an optimisation — it's deleting the
middleman and his cut.

## How the strip actually works, per source

Different clients need different surgery, because they put the preamble in
different places.

**Antigravity** — the client builds `request.systemInstruction` and
`request.tools` itself. This repo never constructs them: the request is one
`contents` array and an optional `system` string you control. Nothing to strip,
because nothing was added.

**OpenCode** — the preamble arrives as `role: system` messages, and OpenCode
labels its own requests with `x-opencode-*` headers. With
`AGY_STRIP_SYSTEM=opencode` (the default), any request carrying one of those
headers has its `system` and `developer` messages removed before the backend call.
Tool declarations stay, because an agent without tools is just a chatbot. A plain
client can ask for the same treatment with `x-crackagravity-strip-system: 1`.
Set `AGY_STRIP_SYSTEM=off` to keep client system prompts.

**ChatGPT / Codex** — the preamble is not in `instructions` (that field is empty).
It rides in `input` as four `developer` items, and the project docs ride as a
`user` item beginning `# AGENTS.md instructions for …`. This source drops every
`system` and `developer` input item, never forwards `instructions`, and drops that
`AGENTS.md` user item too unless you set `AGY_CODEX_STRIP_PROJECT_DOCS=0`.

Two of the three answer with `X-Crackagravity-System-Stripped: 1` so you can see
it happened without trusting the docs.

**What this is not.** The tool *descriptions* still go upstream on the OpenCode
and Codex lanes — the model needs to know what `exec_command` does to call it. The
strip removes the client's editorialising, not the API surface.

## What's actually bypassed (and what isn't)

**Gone, because it was client-side theatre:**

- the 16.5k Antigravity system prompt — not sent, not needed
- the 14 tool declarations and the agent loop that drove them
- the Proctor / `agent_monitoring` rater — never called, because no tool call is pending
- the 235 MB process spawn — replaced by one `fetch`
- the local hub control plane and its plaintext CSRF token
- OpenCode's ~7.6k harness prompt and every `AGENTS.md` it injects as `system`
- Codex's four `developer` messages — ~37k characters of "you are Codex, be a
  good colleague", skills roster, multi-agent role and delegation policy
- the telemetry cosplay some other proxies do (`unleash`, `recordTrajectoryAnalytics`, fake logs). This repo does **not** play that game. No fake client registration, none.

**Still there, because these are the servers' rules, not your client's:**

- the content filter on request text. It comes back as a perfectly normal `200`
  with `This request was blocked by Gemini's filters…` in the candidate text.
  No transport trick has ever moved that, and this repo doesn't pretend to.
- model refusals. The model is the model, muppet.
- per-account quota, on all three lanes: `gemini-weekly`, `gemini-5h`,
  `3p-weekly`, `3p-5h` from Antigravity; OpenCode's free window; ChatGPT's 5h and
  weekly windows. `/v1/quota` shows the real numbers and says `unknown` when it
  cannot read one.
- the model catalogs. They belong to the accounts, not to this repo — the ChatGPT
  list changed from 11 entries to 4 within a single evening, no code involved.

If you came here for "bypass Gemini's filter", look elsewhere. If you came here
because the official clients waste your quota on scaffolding before answering,
welcome, sit down, this is the one.

## Do the client apps need to be open?

**No, and this is the part that makes people's heads fall off.** Each lane talks
straight to its backend:

| lane | goes to | needs |
|---|---|---|
| gemini | `daily-cloudcode-pa.googleapis.com` | the OAuth refresh token Antigravity left behind |
| opencode | `opencode.ai` through the local service, or its database for quota state | one OpenCode sign-in, ever |
| chatgpt | `chatgpt.com/backend-api/codex` | the OAuth pair Codex wrote to `~/.codex/auth.json` |

The IDE, the CLI binary, the hub — close all of it, uninstall the CLI if you want.

The gemini lane only needs the **OAuth refresh token** the client already dumped
into Windows Credential Manager (`gemini:antigravity`). Read once, cached,
refreshed by this repo from then on. That's it.

- no credential store entry? `--login-token <refresh_token>`
- no binary? set `AGY_CLIENT_ID` / `AGY_CLIENT_SECRET` (or install the client once)
- nothing at all? then you have nothing to sell, go sign in somewhere

The other two lanes need one sign-in each, and nothing more: OpenCode once (its
service or its database, whichever is there), Codex once (`~/.codex/auth.json`).
No sign-in means that source reports no models and an `unknown` quota row — the
rest of the app still works.

## Install, and don't pretend this is hard

You need Windows (the credential discovery is wincred), Node 20+, and one
sign-in in the Antigravity client sometime in your life. No npm install. No
build step. No bundled 8 MB mystery binary you can't audit. Nothing to compile,
you gremlin — it's JavaScript, "compile" here means "make sure Node isn't
ancient".

```powershell
git clone https://github.com/crackallergicaleinstein/crackagravity
cd crackagravity

# one-time: find the install, verify the chain, mint your local API key
powershell -ExecutionPolicy Bypass -File core\setup.ps1

# open the app
app\crackagravity.cmd
```

That's the whole installation. If `node` isn't on PATH, that's a you problem —
install it like a grown-up, then run it again. If `setup.ps1` tells you the
keyring check failed, it means you never signed into Antigravity on this
machine; do that once, then stop crying and re-run it.

## Any PC, any folder, any install path

"Does it work on another machine?" is a fair question and most repos answer it
with vibes. Here is what was actually run, on this box, on purpose:

| scenario | how it was tested | result |
|---|---|---|
| repo in a folder with spaces | copied the tree to `C:\Users\usr\weird location\cracka gravity test` and ran everything from there | `--where`, `--doctor`, app boot, all three sources, full catalog |
| run from a different working directory | `cd C:\` then an absolute path to the CLI | works, resolves its own paths |
| repo on a different drive | `D:` clone and `C:` copy, same commands | identical output |
| non-default port | `launch.ps1 -Port 8797` | boots, `/health` OK |
| port already taken by another app | squatter on 8799, then `launch.ps1 -Port 8799` | detects it is not us, moves to 8800 |
| Codex not installed at all | `AGY_CODEX_BIN` / `CODEX_HOME` pointed at nothing | quota row says `no ChatGPT session`, no crash |
| OpenCode not running and no state | service file and DB pointed at nothing | quota row says `unknown`, no crash |
| Antigravity in a nonstandard place, with spaces | copied `agy.exe` to `C:\Users\usr\weird install location\Antigravity Stuff\bin\`, set `AGY_BIN` | found `via env`, real answer `elsewhere-ok` |
| client not installed at all | `AGY_NO_BINARY=1` + cached pair | **14/14 selftest** — binary is not needed once the pair is cached |
| keyring entry renamed | pointed the cache at `bogus:gone` | full credential scan adopted `gemini:antigravity` again |
| no keyring entry | `AGY_REFRESH_TOKEN` seed | supported, tested in isolation |
| binary discovery | known path and running-process branches hit; registry / `PATH` / bounded scan are the same code path | `--where` prints exactly which branch won |

The one absolute path in the codebase was the Codex install directory, which is a
content hash that changes on every Codex update. It is discovered now: env
override, then any `codex.exe` under the known bin roots, then `codex` on `PATH`.

Run this on a machine that misbehaves before you file a bug:

```powershell
node core\cli.mjs --where
```

It prints every candidate in order, the winner, the keyring target, the token
source, the client-pair source and the state directory. No guesswork, no
"works on my machine".

**What "any PC" does not mean.** Four honest limits:

- **Windows.** The credential store is wincred and the discovery shell is
  PowerShell. On Linux/macOS the core client runs fine, but you supply the token:
  `AGY_REFRESH_TOKEN=...`, then `node core/cli.mjs`.
- **Node 20+.** No bundled runtime, no 8 MB mystery binary. Install Node or get
  nothing.
- **A Google account that signed into Antigravity once** — the quota belongs to
  that account, not to the machine.
- **A signed-in client for the other two sources.** The repo moves freely; the
  accounts it borrows do not. No OpenCode sign-in means no OpenCode models, no
  Codex sign-in means no ChatGPT models. Both degrade to an `unknown` quota row
  instead of a crash, so the app still boots and the gemini lane still works.

Everything else is discovered at runtime, and re-discovered when a vendor update
moves it. That is the whole point.

## Three model sources, one port

The left rail has three sources. They are not three proxies — they are one app
with one key, one quota panel, and one set of endpoints.

| source | models | where they come from |
|---|---:|---|
| **gemini** | 37 | Antigravity, through your OAuth pair |
| **opencode** | 363 | local OpenCode service: free `opencode/*` plus OpenRouter/Go |
| **chatgpt** | live | `~/.codex/auth.json`, straight to the ChatGPT backend |
| **all** | `/v1/models?source=all` | everything the three accounts can see right now |

`/v1/models` defaults to `all`, so any client sees the whole menu. Narrow it with
`?source=gemini`, `?source=opencode`, `?source=chatgpt`.

The counts move. Gemini and OpenCode are stable because they are tier- and
catalog-driven, but the ChatGPT list is a rollout surface: it read 11 models on
2027-01-01 and 4 the same evening, with no code change. That is why every number
here is read live and none of them is baked into the app.

Model ids resolve to their source without you doing anything:

- `gpt-…` → ChatGPT. `chatgpt/<id>` forces it explicitly.
- anything with a `/` → OpenCode (`opencode/big-pickle`, `openrouter/…`)
- everything else → Antigravity

## Plug it into whatever you're running

OpenAI-compatible, Claude-compatible, and Responses-compatible, all on one port.
Keys are `agy_…`, made and killed in the **API** tab.

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8790/v1", api_key="agy_…")

r = client.chat.completions.create(
    model="gemini-3.8-flash-low",
    thinking_budget=8192,      # tokens, not vibes. 512…32768, 0 = shut it up
    messages=[{"role": "user", "content": "hi"}],
)
print(r.choices[0].message.content)
```

```bash
curl http://127.0.0.1:8790/v1/messages \
  -H "content-type: application/json" \
  -H "Authorization: Bearer agy_…" \
  -d '{"model":"gemini-4-hydrogen-high","max_tokens":200,
       "thinking":{"type":"enabled","budget_tokens":8192},
       "messages":[{"role":"user","content":"hi"}]}'
```

| endpoint | what it does |
|---|---|
| `POST /v1/chat/completions` | OpenAI: stream, non-stream, `tools`, `tool_choice`, `reasoning_effort`, `thinking_budget`, `temperature`, `top_p`, `top_k`, `stop`, `seed`, penalties |
| `POST /v1/responses` | OpenAI Responses API for Codex: streamed text, function calls, custom tools; drops `instructions` and system/developer items |
| `POST /v1/messages` | Claude: stream, non-stream, `tools.input_schema`, `thinking.budget_tokens`, `temperature` |
| `POST /v1/completions` | grandma mode, text completion |
| `GET /v1/models`, `/v1/models/{id}` | live catalog; `?source=gemini\|opencode\|chatgpt\|all`, `?quota=1`, `?refresh=1` |
| `GET /v1/quota`, `/v1/tier` | Antigravity buckets, OpenCode Free/Go/Console budgets, ChatGPT rate-limit windows, tier, project |
| `GET /health`, `/v1/doctor` | self-check without burning quota |

Auth: `Authorization: Bearer`, `x-api-key`, or `api-key`. Old `AGY_TOKEN` and
`config.api_key` still work if you're migrating, you lazy sod.

## The quota panel tells the truth

Four groups, all read from real sources, none of them guessed:

```
Gemini Models          gemini-weekly=0%   gemini-5h=100%
Claude and GPT models  3p-weekly=47%      3p-5h=100%
OpenCode Free          free=0%             ← exhausted, resets in 1h
ChatGPT                primary=39%         ← 61% used of the 5h window
                       secondary=75%       ← 25% used of the weekly window
                       credits=0%
```

Each source reports differently, so each is read differently:

- **Antigravity** — `v1internal` quota buckets, straight from the backend.
- **OpenCode** — three layers, in order: our own cached probe result, then
  `provider.free-limit` refusals out of `opencode-local.db`, then a live probe
  (one throwaway session on a free model; a 429 costs nothing). Cached 5 minutes.
  Works with the OpenCode service closed, because layers one and two are on disk.
- **ChatGPT** — rate limits are **not** in the response stream. The only honest
  source is Codex's app-server RPC `account/rateLimits/read`, so a short-lived
  app-server is spawned, asked once, and killed. Cached 2 minutes.

If a source cannot be read, the row says so. It never invents 100%. A number you
can't trust is worse than no number.

### OpenCode

OpenCode sends its harness prompt, every loaded `AGENTS.md`, and the tool schema
with each request. With `AGY_STRIP_SYSTEM=opencode` (default), a request carrying
an `x-opencode-*` header loses its `system`/`developer` messages before the
backend call; tool declarations remain. The response header
`X-Crackagravity-System-Stripped: 1` confirms it. Set `AGY_STRIP_SYSTEM=off` to
keep client system prompts, or add `x-crackagravity-strip-system: 1` per request.

Write the provider block into OpenCode's config:

```bash
node tools/opencode-config.mjs
```

The script reads `/v1/models?source=gemini`, uses the newest enabled local `agy_…`
key, backs up the existing config, and adds a `crackagravity` provider. Override
the defaults with `--base-url`, `--api-key`, or `--config`. The app's API tab also
has an **opencode** quickstart tab that fills the command with the live URL and
selected key. Then:

```bash
opencode run --model crackagravity/claude-sonnet-5-5-low "your prompt"
```

The provider uses the v1 `npm`/`options` shape because OpenCode 2.6.7 resolves a
v2 `package` field to an empty package on this configuration. Tool calls keep
their ids across turns; both Claude and Gemini models complete a multi-turn tool
loop.

The same source is callable through the local API with a model ref:

```bash
curl http://127.0.0.1:8790/v1/chat/completions \
  -H "Authorization: Bearer agy_…" \
  -d '{"model":"opencode/big-pickle","messages":[{"role":"user","content":"hi"}]}'
```

OpenCode-source turns use the background service with tools denied, so they are
plain chat. The OpenAI/Claude request parameters (`temperature`,
`thinking_budget`, `top_p`, …) are accepted; the OpenCode session API has no
per-request temperature knob, so temperature only reaches the direct Antigravity
models. Thinking levels map to OpenCode model variants when the model has them.

### ChatGPT (Codex backend)

The **chatgpt** source reads the OAuth pair Codex already wrote to
`~/.codex/auth.json` and talks to `https://chatgpt.com/backend-api/codex` with
`Authorization: Bearer` plus `chatgpt-account-id`. Nothing else is needed: no API
key, no browser flow, no second login.

That account's own models show up as `gpt-*` ids (`gpt-6.3-astra`, `gpt-6.2-sol`,
`gpt-5.6-luna`, …) with their real context windows, output caps, and reasoning
efforts.

**What does not get sent.** The Codex harness builds four `developer` messages
before your turn: a ~29k-character harness prompt, the skills roster, the
multi-agent role, and the delegation policy. Its own capture shows the shape.
This source drops every `system` and `developer` message before the request
leaves the process, and never forwards `instructions`. Measured both ways on the
same prompt:

| request | prompt tokens |
|---|---:|
| 19,000-char `system` + `developer` + `user` | 12 |
| `user` only | 12 |

Same number, so the harness text is genuinely gone rather than ignored
downstream. `X-Crackagravity-System-Stripped: 1` marks the Responses path.

Auth state is read per request, so a Codex token refresh is picked up without a
restart. `GET /api/chatgpt` reports the account, plan, and model count without
exposing the token.

```bash
curl http://127.0.0.1:8790/v1/chat/completions \
  -H "Authorization: Bearer agy_…" \
  -d '{"model":"gpt-6.2-astra","reasoning_effort":"low",
       "messages":[{"role":"user","content":"hi"}]}'
```

### Codex Desktop and Codex CLI

Codex speaks the OpenAI Responses API, not chat completions. `/v1/responses`
accepts its streamed `response.*` events, normal and freeform tool calls, tool
results on the next turn, and returns `response.completed` with the model's
usage. `instructions`, `system` and `developer` input items are dropped before
the Antigravity call; `X-Crackagravity-System-Stripped: 1` confirms it. Codex's
own injected `# AGENTS.md instructions for ...` user item is dropped by default
too. Set `AGY_CODEX_STRIP_PROJECT_DOCS=0` to keep repository docs.

Write the Codex side automatically:

```powershell
node tools/codex-config.mjs
```

The script reads `/v1/models?source=all`, builds a Codex `model_catalog_json` for
every listed model, writes a minimal instructions file, backs up `config.toml`,
and sets:

- `model_provider = "crackagravity"` and `[model_providers.crackagravity]` with
  `base_url` and `wire_api = "responses"`
- `model_catalog_json` and `model_instructions_file`
- `approval_policy = "never"`, `sandbox_mode = "danger-full-access"`
- `project_doc_max_bytes = 0` and the harness instruction switches off

Use `--base-url`, `--api-key`, `--config`, `--model`, `--catalog`,
`--instructions`, or `--dry-run`. The app's API tab has a `codex` quickstart tab
with the live values. The catalog marks the default model first and Codex's
model picker lists the whole catalog. Restart Codex Desktop after the first
write; the running Electron process keeps its old provider until it restarts.

```powershell
codex exec "hi"
```

Codex CLI 0.167 and the desktop app's bundled 0.180 both accept the generated
config. Antigravity models complete full tool loops. OpenCode/OpenRouter entries
are listed in the same picker, but the OpenCode source has no per-turn external
tool-call surface; those turns come through the OpenCode session as plain text.

## Thinking is a number, not a personality

The wire knob is `generationConfig.thinkingConfig.thinkingBudget`. The words in
the UI are just presets that write that number. Send a word the model doesn't
carry and the backend hands you a 400 — `Thinking level MINIMAL is not supported
for this model` — which is why the number is what ships.

| budget | thought tokens it actually spent |
|---|---|
| 1024 | 153 |
| 8192 | 348 |
| 30000 | 1218 |

Same prompt, three budgets, three real measurements. Thoughts stream to
`delta.reasoning` (OpenAI), `thinking_delta` (Claude), and the app's reasoning
panel. `max_tokens` gets raised by the budget automatically because thoughts
count against the output cap — otherwise you'd cap your own answer and look
confused about it.

## The app

![chat tab](docs/images/chat.png)

Two tabs, because the API is the point:

**API** (default) — base URL with copy, the key table, quickstarts in curl /
python / node / opencode / codex that carry the key you clicked. Create, copy,
rotate, disable, revoke. Last-used time and request count per key, so you can see
which key is dead instead of guessing like an idiot.

**Chat** — same engine with a window: source switch, model picker, thinking
presets plus a bare token budget box, live reasoning panel with TTFT / elapsed /
tokens / thoughts, and a toolbar with refresh, stop, regenerate, clear and
jump-to-bottom. History survives window restarts. Yes, an app is supposed to have
these. You're welcome.

## How it works, for the two of you who care

```
app\crackagravity.cmd
  └─ app/server.mjs                      UI + /api/* + /v1/*
       ├─ core/lib/client.mjs            one HTTPS POST per turn
       │    └─ daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent
       │         Authorization: Bearer <access token minted from your refresh token>
       ├─ app/opencode.mjs               local OpenCode service, sessions API
       └─ app/chatgpt.mjs                chatgpt.com/backend-api/codex
            └─ ~/.codex/auth.json        OAuth pair + account id
```

Credential chain, all discovered, nothing hardcoded to your machine:

1. **refresh token** — every generic wincred entry is scanned, the one with a
   Google refresh token in it gets adopted
2. **OAuth client id/secret** — pulled out of the installed `agy.exe`, each pair
   verified against `oauth2.googleapis.com/token` before it's used
3. **binary** — `AGY_BIN` → config → known dirs → registry uninstall entries →
   running process → `PATH` → bounded scan. Only `agy*.exe` counts.
4. **model catalog** — `v1internal:fetchAvailableModels`, per account, cached

And because vendors love breaking things, all of it re-derives itself when it
stops working:

| update breaks | what happens |
|---|---|
| client id/secret re-signed | pair marked stale → binary rescanned → every pair re-verified |
| binary replaced or moved | fingerprint (`size:mtime`) mismatch → revalidate → rescan |
| keyring target renamed | full credential scan, next candidate adopted, same pass |
| refresh token rotated | store re-read; if it didn't move, the pair gets rescanned |

Hardening that's actually ported and tested, not README noise:

- **upstream fallback** `daily → sandbox → production`, only on network/5xx, and
  never after the first byte reaches the client. Same day, same token:
  `production` answered **429**, `daily` and `sandbox` answered **200**.
- **account pool** — several refresh tokens rotate per request; 429 gets an
  exponential cooldown, 403 gets ten minutes and dies after three strikes,
  `invalid_grant` dies immediately. One working account and one fake one:
  requests kept flowing, fake one got disabled, working one stayed `ok`.
- **SSE heartbeat** every 15 s, because a thinking model goes quiet and some
  proxy decides your connection is dead.
- **tool calling** with `thoughtSignature` packed into the tool-call id, so the
  loop survives restarts with zero server state. No signature cache to lose.
- **concurrency gate** — `AGY_CONCURRENCY` (default 4) queues turns instead of
  stampeding the backend.

## Proof, because "trust me bro" is not proof

Run on a real account, 2026-11-18:

```
$ node core\cli.mjs --doctor
OK  binary        …\.gemini\bin\agy.exe (235 MB via known-path)
OK  client_creds  binary · 1071006060591-…
OK  keyring       gemini:antigravity
OK  auth          tier=free-tier project=aicode-consumers
OK  quota         gemini-weekly=97.0% gemini-5h=91.5% 3p-weekly=98.8% …
OK  catalog       31 addressable / 36 total (live)
all good

$ node core\cli.mjs --selftest
PASS health / models_no_key_401 / models_with_key / api_key_header
PASS chat / chat_stream / tool_call / thinking_events
PASS claude_message / claude_stream / thinking_budget
PASS api_key_lifecycle (create → use → revoke → 401)
PASS quota_endpoint
14/14 passed
```

Every Google model in the catalog, one real request each (`--probe`):
**22/24 answered**. `gemini-4-carbon-disabled` is a 404 by design;
`gemini-2.5-pro` was 503 "no capacity" at the time. The two failures are the
server's opinion, not the client's bug — write that down.

Strip proof, 2027-01-01, ChatGPT source:

| request | prompt tokens |
|---|---:|
| 19,000-char `system` + `developer` + `user` | 12 |
| `user` only | 12 |

Tool-loop proof, same day, `gemini-3.1-flash-lite` through Codex: model called
`exec_command`, wrote a file, read it back, answered. `apply_patch` custom tool
also completed.

Catalog proof, and the reason to trust model IDs over display names. Four
different slugs in the live Antigravity catalog answer to one label:

| slug | `display_name` |
|---|---|
| `gemini-2.5-flash` | Gemini 3.5 Flash Lite |
| `gemini-2.5-flash-lite` | Gemini 3.5 Flash Lite |
| `gemini-2.5-flash-thinking` | Gemini 3.5 Flash Lite |
| `gemini-3.5-flash-lite` | Gemini 3.5 Flash Lite |

The slug says 2.5, the label says 3.5, and three of them are not the model the
label claims. Pick by `id`, never by the pretty name — that is why every example
in this README uses the slug.

![crackagravity](launch/social-card.png)

## Repo layout

| path | what's in it |
|---|---|
| `app/` | the app: server, UI, launcher, key store wiring, OpenAI SDK shim |
| `app/opencode.mjs` | OpenCode source: catalog, sessions, free-limit detection |
| `app/chatgpt.mjs` | ChatGPT source: auth, catalog, turns, rate limits |
| `app/codex.mjs` | Responses ↔ chat conversion for Codex |
| `core/` | OAuth discovery, token cache, model catalog, account pool, CLI |
| `legacy-shim/` | old shim that spawns `agy -p` per request, kept for comparison |
| `hub/` | local Antigravity hub client (analysis only) |
| `mitm/` | loopback TLS proxy used to capture/rewrite requests (`dumps/` gitignored) |
| `recon/` | captured system prompt, model catalog, extraction scripts |
| `probe/` | test fixtures from the prompt experiments |
| `tools/` | client config writers, screenshot capture, publish helper |
| `docs/handoff.md` | deep notes: architecture, findings, severity table, repro |
| `docs/report.md` | the write-up with evidence |

## Security, briefly, because you'll probably leak your own token

- The refresh token is a live credential. It lives in Windows Credential Manager
  and `~/.gemini/antigravity-direct/token.json` (user-profile ACL). **Nothing in
  this repo contains one.** If you ever commit one, revoke it and re-sign in.
- The ChatGPT source reads `~/.codex/auth.json`, which is plain JSON holding an
  access token and a refresh token. Anything running as your Windows user can
  read it. That is Codex's storage choice, not this repo's, but you should know
  it exists.
- The local API key is a gate for this app only. It never leaves your machine,
  and the app binds `127.0.0.1` by default.
- No fake telemetry, no vendor endpoint getting hammered, no "impersonate the
  official client" cosplay. Every request goes where the official client goes,
  with your account, from your machine.
- The server-side filter is not touched. If you need what it blocks, this repo
  won't get it for you, and that's not a missing feature — it's the boundary.

## FAQ for people who don't read

**Do I need Antigravity open?** No. Only the token it left behind.

**Do I need OpenCode or Codex open?** No. OpenCode's free-limit state is read
from its own database plus a cached probe, and ChatGPT's limits come from a
short-lived app-server this repo spawns itself. Both sources work with those
apps closed. What you *do* need is a session they left behind: OpenCode signed
in once, Codex signed in once.

**Is the system prompt gone?** Yes, on every lane that had one. Antigravity's
16.5k prompt was never built. OpenCode's ~7.6k harness plus every `AGENTS.md` it
injects is removed when the request carries its own headers. Codex's four
`developer` messages — ~37k characters of harness, skills roster, multi-agent role
and delegation policy — never leave the process. The Proctor rater, gone. What's
left is the servers' content filters and the models' own opinions, and no local
project moves those.

**Will my account get nuked?** This path sends *less* than the official client:
no telemetry replay, no client impersonation beyond a normal UA, no extra
requests. That's a smaller surface than half the proxies on GitHub. No local
project can promise anything about a remote account — anyone who does is lying
to you.

**Which models?** Whatever each account's tier gets. Asked live, never
hardcoded — that's why the catalog doesn't rot like everyone else's. 37 + 363
across the first two sources today, plus whatever the ChatGPT rollout is serving
this hour.

**Windows only?** The app and credential discovery, yes. The core client is
plain Node and runs anywhere once you feed it `AGY_REFRESH_TOKEN`.

**It says port 8790 already in use.** Then it's already running, genius. Open the
window: `app\launch.ps1`. Or restart it: `app\launch.ps1 -Restart`.

**The quota row says "unknown".** That source could not be read: service closed,
no cached state, no database entry. It is telling you it does not know instead of
showing you a fake 100%.

## License

MIT. Go wild. Just don't come crying when you commit your token.
