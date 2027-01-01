# Telegram — update post (EN)

Paste as-is. Plain Markdown, no client-specific syntax.

---

**crackagravity — updated. Three clients, three quotas, one port.**

Your coding apps' limits, now usable for other work. All three lanes are open:

• **Antigravity** — 37 models, your Google account's quota
• **OpenCode** — 363 models, the local service (free + OpenRouter)
• **ChatGPT / Codex** — your own Codex session, live catalog

One key (`agy_…`), one quota panel, one localhost API. OpenAI
`chat/completions`, Claude `/v1/messages`, OpenAI Responses `/v1/responses` —
all on the same port.

**What we did: reverse engineered their system.**

Every client spends your quota on its own scaffolding before your message is
read. We measured it:

• Antigravity: `agy -p "hi"` = **21,830 prompt tokens**. A 65,891-character
system prompt, 14 tool declarations, a separate "rater" request per tool call, a
235 MB process. This repo: **6–38 tokens**.

• OpenCode: ~30,500-character harness prompt plus every `AGENTS.md` as
`role: system`. A 4,000-character system message costs **4,019 prompt tokens**
on the normal path, **18** through here.

• ChatGPT / Codex: `instructions` is empty — the preamble rides in `input` as
**four `developer` messages** (29,439 + 5,411 + 2,160 + 271 characters). With a
19,000-character prefix and without it: **12 prompt tokens both ways**. It never
leaves the process.

**Thinking budget — the invisible restriction, cracked.**

The words in the UI ("low / medium / high") are just presets. What goes on the
wire is a **number**: `thinkingConfig.thinkingBudget`. Send a word the model
doesn't carry and the backend returns 400 — "Thinking level MINIMAL is not
supported for this model". So we send the number. Measured:

1024 → 153 thought tokens
8192 → 348
30000 → 1218

One prompt, three budgets, three real measurements. `max_tokens` is raised by the
budget automatically, because thoughts count against the output cap — otherwise
you'd be capping your own answer.

**Fake model — the catalog lies.**

Four different slugs in the live catalog answer to one name:

`gemini-2.5-flash`, `gemini-2.5-flash-lite`, `gemini-2.5-flash-thinking`,
`gemini-3.5-flash-lite` — all labelled **"Gemini 3.5 Flash Lite"**.

The slug says 2.5, the label says 3.5, and three of them are not the model the
label claims. Pick by `id`, never by the pretty name.

**The quota panel stopped lying.**

Four groups, each read from its own source:

• Gemini: `gemini-weekly`, `gemini-5h`
• Claude/GPT: `3p-weekly`, `3p-5h`
• OpenCode: free-limit state
• ChatGPT: 5h and weekly windows

If a source cannot be read, the row says `unknown`. No fabricated 100% — a number
you can't trust is worse than no number.

**Honest limits:**

• Gemini's server-side content filter and model refusals are **untouched** —
they come back as a normal 200. This is not filter circumvention.
• Windows required (the credential store is wincred).
• One sign-in per source. The repo moves; the accounts don't.
• No npm deps, no build step, no mystery binary.

Code, measurements and the weakness list are in the README.

https://github.com/crackallergicaleinstein/crackagravity

---

## Short version (comment / channel)

crackagravity updated: your coding apps' quotas as a plain localhost API. Three
sources — Antigravity (37 models), OpenCode (363), ChatGPT/Codex — one key, one
quota panel.

We reverse engineered the clients: Antigravity ships 21,830 tokens of scaffolding
per turn, we send 6–38. OpenCode's 4,000-character system message cost 4,019
prompt tokens, now 18. Codex sends four `developer` messages (~37k characters),
now zero.

Thinking is a number, not a word: 1024/8192/30000 → 153/348/1218 thought tokens,
measured. And four different slugs in the catalog share one "Gemini 3.5 Flash
Lite" label — use the model id.

https://github.com/crackallergicaleinstein/crackagravity

---

## One-liner (X / bio)

crackagravity: three coding clients' quotas behind one localhost API. We cut
their prompts — 21,830 → 6–38 tokens. Thinking is a number, not a word.
https://github.com/crackallergicaleinstein/crackagravity
