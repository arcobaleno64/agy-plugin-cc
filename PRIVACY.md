# Privacy and Data Handling

This document states exactly what `agy-plugin-cc` reads, what it sends, where it
sends it, and what it keeps. Every claim here is checkable against the source
files cited beside it. If you find a statement that the code does not support,
that is a bug — report it as described in [`SECURITY.md`](SECURITY.md).

Applies to plugin version 0.26.x. Every claim below was re-checked against
the source at that version, not carried forward.

---

## 1. The plugin operates no service

- **No remote endpoint of its own.** The plugin makes no HTTP requests, opens no
  sockets, and performs no DNS lookups. There is no `fetch`, `http`, `https`,
  `net`, or `dns` call anywhere in `plugins/gemini/scripts/`. The only URLs in
  the source are install instructions inside error messages
  (`scripts/gemini-companion.mjs`).
- **No telemetry, analytics, crash reporting, or update check.** None exists to
  disable.
- **No dependencies.** `package.json` declares neither `dependencies` nor
  `devDependencies`; everything runs on the Node standard library. There is no
  third-party package that could collect anything.
- **Nothing is sent to the maintainer.** The maintainer receives only what you
  choose to put in a GitHub issue or a security advisory.

---

## 2. What leaves your machine

Data leaves your machine on exactly one path: the plugin spawns the **Gemini CLI
or Antigravity CLI (`agy`) binary you installed**, and that binary sends your
prompt to Google. The plugin is the thing that assembles the prompt; Google's CLI
is the thing that transmits it.

Every prompt, on both engines, travels on child-process `stdin` (piped through
`runCommandStreaming` / `spawn` for live AGY turns and reviews, or `input` on
`spawnSync` via `runCommand` for Gemini and probes) and never enters `argv`
(`buildCliArgs`, `scripts/lib/engine.mjs`; `scripts/lib/gemini.mjs`). Live AGY
progress events strip directory prefixes down to basenames and omit search
queries, shell command arguments, and raw file contents before writing job status or log lines. AGY below
1.1.12 is refused at engine detection (`AGY_MINIMUM_VERSION`, `scripts/lib/engine.mjs`), so the historical `< 1.1.2`
positional prompt fallback no longer exists; the optional zero-turn login probe
(`probeAgyLogin`, `scripts/lib/gemini.mjs`) passes only the fixed literal `-p /quota`.

On Windows, `agy` must resolve to an absolute `.exe` (`resolveAgyExecutablePath`,
`scripts/lib/engine.mjs`) and is always spawned with `shell: false`. A bare
command name such as `gemini` is first resolved to an absolute executable — or,
for an npm shim, to the entry script its package names — and spawned with
`shell: false` (`resolveSpawnTarget`, `scripts/lib/process.mjs`). Only a bare
name that resolution cannot identify falls back to a shell command line, where
only validated flags (e.g. model IDs constrained by `SAFE_MODEL_ID` in
`scripts/lib/engine.mjs`, quoted via `quoteForWindowsShell` in
`scripts/lib/process.mjs`) enter `argv` while the prompt remains on `stdin`.

See [`SECURITY.md`](SECURITY.md) for the process-boundary details.

What gets assembled depends on the command:

| Command | Repository data included | Limits and redaction |
|---|---|---|
| `/gemini:rescue` | Your instruction text only | — |
| `/gemini:review`, `/gemini:adversarial-review` | `git status`, staged and unstaged diffs or a branch diff, and the contents of untracked files (`scripts/lib/git.mjs`) | Secret-file contents withheld; 400,000-character total cap; untracked files skipped above 24 KB, and skipped entirely if binary, a directory, or a broken symlink |
| `/gemini:transfer` | `git status -s` plus a per-file diff (`scripts/lib/transfer-context.mjs`) | Secret-file contents withheld; 5,000 characters per file; 25,000 characters total |

Truncation is announced **inside** the content that is sent and returned to the
caller as structured state. A truncated review is never recorded as an approval,
so correctness does not depend on the model relaying the notice.

**The table describes what the plugin assembles, not the ceiling on what Google
receives.** Gemini CLI and AGY are agentic: they run in your workspace directory
and can read files on their own initiative while working on the prompt. For
`/gemini:rescue` in particular, the plugin sends your instruction and nothing
else, but the CLI may then read whatever it judges relevant — including files no
redaction rule here ever saw. The limits and redaction above bound the plugin's
contribution; they do not sandbox the engine. AGY offers no path boundary the
plugin can enforce. Gemini CLI has a container sandbox, but the plugin neither
enables it nor requires its Docker/Podman dependency, so no dispatched path has
an enforced filesystem boundary. On AGY builds advertising `--settings`, the
plugin writes a temporary one-shot `--settings` deny file (deleted on turn exit)
and checks parent directories (up to 64 hops) for `.agents`/`.agent`/`_agents`/`_agent`
customization files by existence only (`scripts/lib/agy-settings.mjs`). Both
behaviors are measured in [`docs/THREAT-MODEL.md` §7.2](docs/THREAT-MODEL.md),
which also records the remaining gaps. If a workspace contains material that must
not reach Google, do not run a delegated task in it.

### Secret-file redaction

Files whose names look like credential stores — `.env` and `.env.*`, `*.env`,
`*.pem`, `*.key`, `*.p12`/`*.pfx`/`*.crt`/`*.keystore`, `.npmrc`, `.netrc`,
`credentials.json`, `*_creds.json`, `secret(s).json|yml|yaml|env`, SSH private
keys (`id_rsa`, `id_ed25519`, `id_ecdsa`, `id_dsa` prefixes excluding `*.pub`) —
have their contents replaced with a placeholder before the prompt is built. The
diff header is kept, so the review still knows the file changed. One definition
covers both the review and transfer paths (`scripts/lib/secrets.mjs`).

**Known limit, stated plainly:** detection is by filename only. A credential
pasted into an ordinary source file, hardcoded in a config, or embedded in a
test fixture is **not** redacted on any path. This is not a secret scanner, and
it has never been one. Treat the diff you are about to review as the thing you
are sending.

### The one automated send, and how it is gated

The optional Stop review gate (`scripts/stop-review-gate-hook.mjs`) can run an
adversarial review of your working tree without a fresh command from you. It
fires only when **both** conditions hold:

1. you enabled it explicitly (`stopReviewGateEnabled`, set through
   `/gemini:setup`; it defaults to off), **and**
2. a `--write` task has completed or returned partial output in this workspace
   (a partial task may already have edited files).

Disable it the same way you enabled it. Nothing else in the plugin transmits
anything without a command you typed.

### Third parties

Whatever the Gemini CLI or AGY sends is then governed by Google's terms and
privacy policy for that product, including any retention or model-training
practices they apply to your plan tier. This project has no control over, and no
visibility into, what happens after the prompt reaches Google:

- Gemini CLI: <https://github.com/google-gemini/gemini-cli>
- Antigravity: <https://antigravity.google/>
- Google Privacy Policy: <https://policies.google.com/privacy>

Review those terms for your plan before sending proprietary code.

---

## 3. What is read from your machine

Beyond the workspace you invoke a command in, the plugin reads four things
outside it — all locally, none transmitted:

| Path | What is read | Why |
|---|---|---|
| `~/.gemini/oauth_creds.json` (or `$GEMINI_HOME`) | The token **expiry timestamp** only | To report Gemini auth status and to keep `auto` routing from selecting an unauthenticated CLI (`scripts/lib/gemini-auth.mjs`) |
| `~/.gemini/settings.json` | The `security.auth.selectedType` string only | To tell a personal plan from a Code Assist plan, which differ in CLI access (`scripts/lib/gemini-auth.mjs`) |
| `~/.gemini/antigravity-cli/brain/` or `~/.antigravity-cli/brain/` | AGY's own conversation transcript for the run it just started | **Narrowed in 0.25.0.** It is no longer a version fallback — every supported AGY answers in a JSON envelope. It is read in exactly one case: AGY was killed before it printed anything, so the turn ran and was billed and its output survives nowhere else (`scripts/lib/agy-transcript.mjs`, `scripts/lib/gemini.mjs`). A run that prints its envelope never reads it. |
| Your OS keychain, two fixed entries only | **Whether** `gemini-cli-api-key/default-api-key` or `gemini-cli-oauth/main-account` exists — never the stored value | Gemini CLI 0.53.1 keeps credentials there, so without this check a user who authenticated through the CLI is read as unauthenticated and `auto` routes past a working gemini (`scripts/lib/gemini-auth.mjs`) |

Antigravity (`agy`) authentication credentials and keyring entries are never read
at all (`getAgyLoginStatus`, `scripts/lib/gemini.mjs`). On the Gemini CLI side,
the token value itself is never logged, copied, or transmitted, and
`GEMINI_API_KEY` and `GOOGLE_API_KEY` are checked for presence only; their values
are never read into a prompt.

### The keychain check, in detail

It runs your platform's own credential tool as a child process, asks about the
two Gemini CLI entries by exact name, and reads only whether they exist:

- **macOS** — `security find-generic-password -s <service> -a <account>`.
  Deliberately without `-w`, the flag that would print the password. The
  command's output is discarded unread; only its exit status is used.
- **Linux** — `secret-tool search …`, not `secret-tool lookup`, which prints the
  secret. Output likewise discarded unread.
- **Windows** — `cmdkey /list:<service>/<account>`. `cmdkey` never prints
  credential values, and the query names one target rather than enumerating
  every credential on the machine.

Each probe is capped at two seconds, runs at most once per command, and treats
every failure as "no credential". To switch it off entirely, set
`GEMINI_COMPANION_DISABLE_KEYCHAIN=1`; the only consequence is that `auto`
routing may skip a gemini CLI whose credential it can no longer see, which you
can override with `--engine gemini`.

### What the plugin does not touch

- Claude memory (`~/.claude/`, `CLAUDE.md`, `MEMORY.md`) — never read.
- Claude Code conversation history, transcripts, or summaries — never read.
- Files you uploaded to Claude — never read.
- Your credentials as values — see above.
- Any other keychain entry. The probe asks about two entries by exact name and
  never enumerates.
- Any other home-directory content. The paths in the table are the whole list.

The hooks are the one place Claude Code hands the plugin more than it asks
for: a JSON payload whose documented fields include a `transcript_path`
pointing at the session's own conversation log. Whatever that payload holds,
each hook parses it and takes only these fields:

| Hook script | Fields read off the payload |
|---|---|
| `scripts/session-lifecycle-hook.mjs` | `session_id`, `cwd`, `hook_event_name` |
| `scripts/stop-review-gate-hook.mjs` | `cwd` |

Those four fields are the whole list, and `transcript_path` is never
dereferenced. Claude Code does assign the plugin one directory it reads and
writes — `$CLAUDE_PLUGIN_DATA/state/…`, holding this plugin's own job records
and nothing else, itemised in §4 below. It contains no conversation data, and
the plugin opens no other path Claude Code owns.

---

## 4. What is stored locally, and where

Nothing is stored remotely. Two local locations, both prunable, both yours:

### Transfer snapshots

`<workspace>/.omc/transfers/transfer-*.json` — written by `/gemini:transfer`,
containing the workspace path, your instructions, `git status`, and the redacted
diff. The 20 most recent are kept; older ones are deleted on each new transfer
(`scripts/lib/transfer-context.mjs`). `.omc/` is in `.gitignore`, so snapshots
are not committed by accident.

### Job state and logs

`$CLAUDE_PLUGIN_DATA/state/<workspace-slug>-<hash>/` — Claude Code's per-plugin
data directory — containing `state.json`, `jobs/<id>.json`, and `jobs/<id>.log`
for background jobs. Outside Claude Code, where that variable is unset, it falls
back to `<system temp>/gemini-companion/<workspace-slug>-<hash>/`. Setting
`GEMINI_COMPANION_DATA` overrides both.

The 50 most recent jobs are kept; older records and their log files are deleted
together (`scripts/lib/state.mjs`). The directory name derives from your
workspace path so separate projects do not share state; ending a Claude Code
session removes that session's jobs (`scripts/session-lifecycle-hook.mjs`).

Delete either directory at any time. The plugin recreates what it needs.

---

## 5. Changes to this document

New data collection, new transmission, new retention, or a new remote service is
a material change: it requires a threat-model review, a `SECURITY.md` update,
this document updated in the same pull request, and at minimum a MINOR version
bump. See [`docs/THREAT-MODEL.md`](docs/THREAT-MODEL.md).
