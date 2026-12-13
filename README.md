# trapkit

**Negative memory for coding agents: traps, not tips.**

An agent will walk into the same dead end seven times in one session — re-guessing the same edit, re-reading the same directory, re-encoding the same file. `CLAUDE.md` doesn't help here: it's advice, and advice gets skimmed.

trapkit is the other half — a small local library of **proven dead ends**. When an agent repeats one, it gets a single message: *this path failed before, here's the exit.*

Real output, only the long tail of the last line trimmed:

```text
[trapkit] this dead end was hit before (trap-f5d40a · score 0.89)
symptom: Edit/Write guesses the target text: the string is missing, matches in several
         places, the file changed underneath, or old_string equals new_string
do not:
  - Nudging whitespace or indentation inside old_string and retrying → it still does not
    match, usually burning another 3 to 5 rounds
  - Turning on replace_all as soon as the error reports N matches → rewrites every
    identical snippet and damages unrelated code
instead: Read before every replace: fetch the current text of the target with Read or
         Grep, then make the smallest edit that does the job…
```

## The session that made me build this

One real session, 143 tool calls, same error seven times:

```text
step 18  Edit  old_string(76 chars)    → String to replace not found in file
step 19  Edit  old_string(109 chars)   → String to replace not found in file
step 20  Edit  old_string(96 chars)    → String to replace not found in file
step 24  Edit  old_string(101 chars)   → String to replace not found in file
step 25  Edit  old_string(87 chars)    → String to replace not found in file
step 44  Edit  old_string(1028 chars)  → String to replace not found in file
step 75  Edit  old_string(121 chars)   → String to replace not found in file
```

The session then ended with a successful `Edit`. The path was never blocked — the agent simply had no memory of having been there. With trapkit installed, attempt #2 instead gets *read the current text first; stop re-guessing it*.

## Why "negative" memory

Positive memory (what the codebase *is*) is already crowded: rules files, project docs, retrieval. Negative memory (what *fails*) has no standard shape, and — more usefully — it transfers between projects. Your `CLAUDE.md` is useless to me. "`prisma migrate dev` silently resets on drift" is useful to everyone.

Two properties matter more than the count of traps:

- **It fires on a signature, not a topic.** A rules file spends context on every turn; a trap spends it once, when a matching error actually appears.
- **It is falsifiable.** Every trap names where it came from — a commit, a transcript line, or the verbatim error in its trigger — and carries a confidence score that drops when you mark it wrong.

## How it works

```
transcripts ──▶ fingerprint ──▶ candidate ──▶ draft ──▶ (human writes the exit) ──▶ trap
                                                                                    │
                              agent tool call ──▶ match ────────────────▶ inject ◀──┘
```

1. **Fingerprint** — compress an error into a stable key (paths, line numbers, UUIDs, digits normalized). The same bug on two machines gives the same key.
2. **Mine** — scan your own agent transcripts: an error that repeats, followed by a successful edit on the same file, is a candidate.
3. **Draft** — auto-write symptom, wrong paths, evidence. `correct_exit` is always written by a human: the machine can see *what* finally worked, not *why* it was right.
4. **Match** — score every trap against the current call, return the best one if it clears `0.5`.
5. **Inject** — via Claude Code hooks (automatic, after a failing call) or via MCP (`trap_check`, on demand).

| Trigger | Compares | Adds |
|---|---|---|
| `error_fingerprint` (exact) | normalized key | 0.95 |
| `error_fingerprint` (fuzzy) | token overlap ≥ 0.75 | 0.40–0.80 |
| `error_fingerprint` (same class) | `SyntaxError` vs `SyntaxError` | 0.65 |
| `path_is_dir` | `stat` on the target path — a fact, not a similarity | 0.95 |
| `symbol` | substring in error + file + command | 0.75 |
| `command_pattern` | regex on the command | 0.70 |
| `path_glob` | glob on the file path | 0.35 |

Final score is clamped to 1 and multiplied by the trap's `confidence`. Only the top match is returned: matching three traps is the same as matching none.

A weak trigger (`command_pattern`, `path_glob`) cannot reach the threshold on its own when the trap's real evidence is an `error_fingerprint`: running `npm install` is not the same dead end as an `EPERM`, so it only matches together with the fingerprint. `path_is_dir` is the exception — it is a `stat()` fact, checkable before the call.

Glob matching is case-insensitive and supports `*`, `**` and `?`; character classes (`[abc]`) and brace expansion (`{a,b}`) are not supported.

## Quickstart

Requires Node ≥ 18. No dependencies, no build step.

```bash
git clone <repo-url> trapkit && cd trapkit
npm test                                    # 84 tests, no network

node src/cli.js scan --out candidates.json  # mine your own transcripts
node src/cli.js scan --pod .pod/events.jsonl # or mine DSH evidence captured by pod-lite
node src/cli.js draft                       # auto-draft what looks like a dead end
node src/cli.js drafts                      # review; reject the ones that aren't traps
node src/cli.js approve draft-xxxx --exit "read the file before editing it"
node src/cli.js replay                      # coverage + retries it would have saved
node src/cli.js doctor                      # is the install actually working?
```

Wire it into Claude Code:

```bash
node src/cli.js install --dry-run   # show the exact JSON that will be added
node src/cli.js install             # writes ~/.claude/settings.json, keeps a backup
node src/cli.js uninstall           # removes only trapkit's entries
```

`install` resolves the absolute `node` binary and hook path for this machine — required on Windows, where GUI-launched editors don't inherit your shell `PATH`. It claims only entries whose command points at this package's `hook.js` (absolute path, slash- and case-normalised) and leaves your `env` block alone; `uninstall` removes exactly those entries and writes nothing when it finds none. The first `settings.json.bak-trapkit` is kept, so installing twice does not overwrite the real original. If you'd rather wire it by hand, `hooks/settings.snippet.json` shows the shape.

## Reviewing pull requests

`.github/workflows/ocr-review.yml` runs open-code-review on every same-repo PR and posts the findings as inline review comments; if the API rejects an anchor, the whole report degrades to one summary comment. Add a repository secret `ANTHROPIC_AUTH_TOKEN`; `ANTHROPIC_BASE_URL` and `ANTHROPIC_MODEL` are optional repository variables (defaults: DeepSeek's Anthropic-compatible endpoint and `deepseek-flash`). Fork PRs are skipped, because they receive no secrets.

Wire it into any MCP client:

```json
{
  "mcpServers": {
    "trapkit": {
      "command": "node",
      "args": ["/absolute/path/to/trapkit/src/mcp.js"]
    }
  }
}
```

MCP tools: `trap_check`, `trap_report`, `trap_new`, `trap_list`. Outside Claude Code this is pull-based — the agent has to call `trap_check` itself, so expect a lower hit rate than hook injection.

## What it deliberately does not do

This section decides whether you should keep it installed.

| Won't catch | Why |
|---|---|
| Transient failures (`model temporarily unavailable`) | Retrying is *correct* here. A trap would teach the agent to give up. |
| "The user declined this tool call" | A human decision, not a dead end. |
| Anything below `Exit code 1` | Too little signal to tell one dead end from another. |
| Dead ends with no checkable precondition | Most `Edit` failures. They're handled *after* the failure, not before. |
| A command prefix after `&&` or `;` | Inferred `command_pattern` triggers are anchored at `^`, so a wrapper hides them — and a command alone is weak evidence anyway. |
| Preferences (style, naming, architecture) | That's a rules file's job. Traps are for things that always fail. |
| Agents other than Claude Code | Hooks are Claude Code's format. Transcript mining assumes `~/.claude/projects`. |

A trap must satisfy three things: it **always** fails, it has a **concrete exit**, and it has **provenance** (a commit, a transcript line, or the verbatim error it triggers on). A trap without an exit just makes the agent try ten other wrong things.

## Honest numbers

Measured on one Windows machine, 41 sessions / 156 error events:

```
coverage           40.2%   (47 / 117 actionable errors matched by 7 traps)
retries saved      ~20     (repeat attempts within the same session)
pre-emptible       1 of 7  traps has a condition checkable before the first attempt
false positives    0 recorded, but nothing has run in real work yet
```

That third row is the structural limit: post-hoc injection only saves the *second* attempt onward. Coverage grows easily; pre-emption does not, because most errors have no precondition you can check before acting.

**The one thing not measured here: whether an injection changes what the agent does next.** Everything above counts opportunities. None of it proves the agent takes the exit. That needs real usage over weeks, not more benchmarking.

## Latency

A hook is a fresh process per tool call, so startup cost *is* the product cost.

```
hook end-to-end   p50 ~320ms   p95 350–475ms
node cold start   ~220ms
our own overhead  ~95ms
```

The spread is machine state, not trap count: the same build measured p50 199ms idle and 451ms while the test suite was running. Roughly two-thirds of the budget is Node boot and is not recoverable without a long-lived daemon. If that bothers you, install only the `PreToolUse` hook (fewer invocations) rather than dropping checks. With 7 traps, loading the library is cheap; a 500-trap library would need an index.

## Maintenance

```bash
node src/cli.js doctor    # is the install actually working?
node src/cli.js verify    # do the traps' evidence still resolve?
```

`verify` checks every trap's `evidence.transcript` against sessions that still exist, and refuses traps without `correct_exit`. Traps shipped in this repo have no transcript reference — there is nothing local to re-check, so they are skipped.

## Privacy

- Reads `~/.claude/projects/**/*.jsonl` — **read-only**, never writes there.
- User data lives outside the package: `TRAPKIT_HOME` (default `~/.trapkit`) holds `traps/`, `drafts/`, `rejected/`, `stats.json` and `events.jsonl`. The installed package directory is never written, so an upgrade cannot delete your traps and a read-only install (npx, Program Files) works.
- No network calls, no telemetry, no account.
- `scan` output (`candidates.json`) contains absolute paths and file fragments from your machine. It is gitignored. Don't commit it.
- Drafts record structure, not content: `old_string(3046 chars)`, never the text itself. The `symptom` is path-masked and a command is kept only as a `cmd` marker, so a draft that gets approved never carries an absolute path or a command line into the shared library.
- Rejected drafts stay local in `~/.trapkit/rejected/`, because the decision "this is not a dead end" is worth keeping. `reject` writes only the fingerprint and the reason — never paths, commands, previews or session ids. The `rejected/` shipped in this repo is read-only history.
- `install` only claims hook entries that point at this package's `hook.js`, keeps the first `.bak-trapkit` backup, and `uninstall` removes exactly those entries.

## Trap format

```json
{
  "id": "trap-f5d40a",
  "kind": "tooling",
  "trigger": [
    { "type": "error_fingerprint", "value": "generic|<tool_use_error>String to replace not found in file." },
    { "type": "symbol", "value": "String to replace not found in file" }
  ],
  "symptom": "Edit/Write guesses the target text: the string is missing, matches in several places, the file changed underneath, or old_string equals new_string",
  "wrong_paths": ["Nudging whitespace or indentation inside old_string and retrying → it still does not match, usually burning another 3 to 5 rounds"],
  "correct_exit": "Read before every replace: fetch the current text of the target with Read or Grep, then make the smallest edit that does the job…",
  "evidence": { "commit": null, "transcript": null },
  "ecosystem": null,
  "confidence": 0.89,
  "hits": 3,
  "false_positives": 0,
  "scope": "repo"
}
```

`confidence` self-calibrates: `trap_report hit` adds `+0.02`, `wrong` subtracts `0.06` (or `0.15` once the false-positive rate passes 20%). A `miss` is counted separately and never moves the confidence. A trap that keeps misfiring eventually drops below the threshold and stops matching.

`hits`, `false_positives`, `misses`, `confidence` and `updated_at` are runtime statistics, not trap definition: `trap_report` writes them to `TRAPKIT_HOME/stats.json` (default `~/.trapkit/stats.json`) and `loadTraps()` merges them back by id. Reporting therefore never rewrites a trap file, and the bundled `traps/` is read-only. `approve` drops `evidence.transcript` at the same time, so a trap that leaves the machine keeps only the reproducible parts.

`evidence.transcript` is `null` in the bundled traps: the fingerprint is the part anyone can reproduce, and a private session id would only leak local data. Traps mined on your own machine do carry one, and `verify` re-checks it.

## CLI

```
scan      mine transcripts for candidates
replay    measure coverage and savings against real history
draft     turn candidates into draft traps
drafts    list drafts awaiting review
approve   promote a draft (requires --exit)
reject    archive a draft with a reason, so it's never proposed again
list      show active traps
check     match one error against the library
report    record hit / miss / wrong
mcp       run as an MCP stdio server
hook      run as an agent hook (reads stdin)
install   write hooks into ~/.claude/settings.json
uninstall remove only trapkit's hooks
doctor    check the install (--json)
verify    check trap evidence is still traceable (--json)
bench     measure hook startup latency
```

`list`, `check`, `doctor` and `verify` accept `--json` for agents and CI.

## Status

Early prototype. Not on npm — clone and run. 7 traps, no registry, no shared packs.

The interesting question isn't "can it collect more traps" — it's whether an injected trap actually changes what the agent does next. That needs real usage data, not more code.

MIT.
