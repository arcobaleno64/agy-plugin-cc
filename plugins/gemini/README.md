# agy-plugin-cc — Gemini / Antigravity Companion for Claude Code

agy-plugin-cc is a Claude Code companion for running Gemini CLI or Antigravity CLI (agy) as a cross-model task delegate and code reviewer, with pragmatic and adversarial review, MCP tools, and background jobs.

> **Independent project.** Community-maintained, and **not affiliated with, endorsed by, or sponsored by Google LLC or Anthropic**. "Gemini" and "Antigravity" are trademarks of Google LLC and "Claude" is a trademark of Anthropic; all are used here only to name the tools this plugin works with.

Full documentation, comparison tables, and measurements: **[repository README](https://github.com/arcobaleno64/agy-plugin-cc#readme)**.

## Why this plugin?

It keeps both engine paths, exposes Claude Code-native `/gemini:*` commands, and supports foreground or background delegation without adding a hosted intermediary. See the measured [Gemini / Antigravity plugin comparison](../../docs/COMPARISON.md) for scope and trade-offs.

---

## Install

```
/plugin marketplace add arcobaleno64/agy-plugin-cc
/plugin install gemini@agy-plugin-cc
/reload-plugins
```

**You must supply the engine yourself.** The plugin ships no model access and no credentials of its own.

| Requirement | Notes |
|---|---|
| Node.js ≥ 18 | No dependencies; standard library only. |
| **One of** Gemini CLI ≥ 0.40 **or** AGY ≥ 1.1.12 | AGY ≥ 1.1.12 is enforced at engine detection; run `agy update` if older. |
| Authentication | Run `gemini` or `agy` once interactively. Each engine authenticates independently. |

Gemini CLI needs a Standard/Enterprise account or an API key — Google ended consumer access on 2026-06-18. **AGY is the practical default.**

Verify with `/gemini:setup`.

---

## Three things it does

**Review the change you are about to commit**

```
/gemini:review --wait
```

Sends `git status` and your diff to the engine and returns findings. Add `--deep` to let it read beyond the diff.

**Argue with a design decision**

```
/gemini:adversarial-review --wait the retry logic in the queue worker
```

Same input, adversarial prompt: it challenges the approach rather than hunting bugs. Findings come back with severity ratings.

**Hand off a long investigation**

```
/gemini:rescue --background why does the integration suite hang on Windows only
```

Runs detached; collect it later with `/gemini:status` and `/gemini:result`.

All commands: `review`, `adversarial-review`, `rescue`, `transfer`, `setup`, `status`, `result`, `cancel`. Each carries its own `argument-hint`; type `/gemini:` to see them.

---

## What it sends, and where

The plugin **operates no remote service or raw API reverse-proxy of its own** — no HTTP requests, no telemetry, no analytics, no update check, no third-party dependency, and no reading of Antigravity authentication credentials.

Data leaves your machine on exactly one path: the plugin spawns **the unmodified local Gemini CLI or `agy` binary you installed** (using `agy`'s official headless print mode with `stdin` prompt delivery and `stream-json` output collection), and that binary sends the prompt to Google. What happens next is governed by Google's terms for your plan tier.

| Command | What is assembled | Redaction |
|---|---|---|
| `review`, `adversarial-review` | `git status`, diffs, untracked file contents | Secret-looking files withheld by filename; 400,000-character cap |
| `rescue` | Your instruction text only | — |
| `transfer` | `git status -s` and a per-file diff | Secret-looking files withheld; 25,000-character cap |

**Two limits stated plainly.** Redaction is by *filename* — a credential pasted into ordinary source is not caught. And the engine is agentic: once running, it can read files on its own initiative that no rule here ever saw. AGY offers no enforceable path boundary; Gemini CLI has a container sandbox, but this plugin does not enable it or require its Docker/Podman dependency. No dispatched path is therefore filesystem-confined by the plugin.

Full detail, every claim cited to its source file: **[PRIVACY.md](https://github.com/arcobaleno64/agy-plugin-cc/blob/main/PRIVACY.md)** · **[THREAT-MODEL.md](https://github.com/arcobaleno64/agy-plugin-cc/blob/main/docs/THREAT-MODEL.md)**.

---

## Permissions and hooks

The plugin spawns child processes (`git`, and the engine CLI you installed) and writes job state under Claude Code's plugin data directory. It installs three hooks:

| Hook | What it does | Default |
|---|---|---|
| `SessionStart` | Exports `GEMINI_COMPANION_SESSION_ID` so jobs can be attributed to a session. | Always on |
| `SessionEnd` | Terminates **this session's** still-running background jobs and removes **all** of that session's job records — finished ones included, so their results are no longer retrievable. Other sessions' jobs, and jobs queued through the MCP tools (which carry no session id), are untouched. | Always on |
| `Stop` | Optional review gate: runs an adversarial review at the end of **every agent turn**, not once at session end, and can block the stop. | **Off** |

The Stop gate is the only thing that reaches the engine without a command you typed, and it is **off unless you turn it on** (`/gemini:setup --enable-review-gate`). It fires only after a `--write` task has completed or returned partial output in that workspace; partial counts because edits may already exist. It fails **open** when the review cannot run — the stop proceeds with a visible notice rather than trapping you.

Nothing here reads `~/.claude/`, `CLAUDE.md`, your conversation history, or files you uploaded to Claude.

---

## Support

- **Issues and questions**: <https://github.com/arcobaleno64/agy-plugin-cc/issues>
- **Security reports**: [GitHub Security Advisories](https://github.com/arcobaleno64/agy-plugin-cc/security/advisories/new), or <arcobaleno830623@gmail.com>. See [SECURITY.md](https://github.com/arcobaleno64/agy-plugin-cc/blob/main/SECURITY.md) — read the threat model first, as the highest-rated item there is known and documented rather than undisclosed.
- **A claim in PRIVACY.md the code does not support** is a documentation defect worth reporting as one.

Licensed MIT. Derived from [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) (Apache-2.0) — see [NOTICE](https://github.com/arcobaleno64/agy-plugin-cc/blob/main/NOTICE).
