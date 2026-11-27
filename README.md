<!-- brand:start -->
# SunSet

> Agents propose; only humans ship.
<!-- brand:end -->

Finishes Flagsmith experiments end to end: deterministic verdict → LLM decision memo → human
approval → ship the winner via the Flagsmith API → AST codemod removes the losing code → GitHub PR.

> Status: Phase 5 (MCP server, `approve`). Built for Toggle Wars (Flagsmith Experimentation Hackathon), Track 02.

## Why

Starting an A/B test is easy. Finishing one (reading the stats, rolling out the winner, deleting the
losing code and the flag) is manual, so flag debt piles up. Flagsmith's own MCP server deliberately
keeps write actions away from agents. This tool keeps that stance: agents can only propose; a human
approves in the terminal and merges the PR.

## Quick start

```sh
docker compose -f infra/docker-compose.yml up -d   # Flagsmith v2.294.0 on http://localhost:8000
cp .env.example .env                               # fill in keys (see Configuration)
npm install
npm run build
npx sunset doctor
npx sunset list
```

## Use SunSet from your AI agent

```sh
npm run build
npx sunset mcp install --client claude-code   # prints the command below with your absolute path
claude mcp add sunset -- node <repo>/packages/mcp/dist/index.js
```

Then ask: _"Which of my Flagsmith experiments are ready to close?"_ The server reads `.env` from this
repo (env vars set by the client win), so no keys go into the client config. Cursor / VS Code: `--client cursor|vscode` prints their JSON.

**Safety model: agents propose, only humans ship.** The server has four tools:
`sunset_list_experiments`, `sunset_assess_experiment`, `sunset_get_plan` (read-only) and
`sunset_propose_close`, which saves a plan and runs the codemod as an in-memory dry run (no Flagsmith
write, no file, branch or PR). There is no ship/apply tool, the same choice Flagsmith made for its own
MCP server. Every proposal ends with `sunset approve <planId>` (expires in 30 min), which a human runs
in a terminal: it re-checks the data (refuses if the verdict changed), asks you to type the winner,
then ships, verifies, cleans up and opens the PR. Experiment names, hypotheses and metric names are
returned in fenced `data` blocks and the agent is told to treat them as data, not instructions.

## Configuration

| Variable | Where to get it |
|---|---|
| `FLAGSMITH_API_URL` | `http://localhost:8000/api/v1/` |
| `FLAGSMITH_ADMIN_API_KEY` | Organisation Settings → API Keys → admin key |
| `FLAGSMITH_ENVIRONMENT_KEY` | Environment → SDK Keys → client-side key |
| `FLAGSMITH_SERVER_KEY` | Environment → SDK Keys → server-side key |
| `FLAGSMITH_PROJECT_ID` | `/project/<id>/…` in the UI URL |
| `GROQ_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL` | optional, decision memo LLM: Groq `openai/gpt-oss-120b` by default; `--offline` uses Ollama `qwen2.5-coder:7b` |
| `LLM_TIMEOUT_MS` | optional, default 20000; a CPU-bound local Ollama may need 120000 |
| `VERIFY_IDENTITIES_FILE` | optional, `{"identities": [...]}` from the demo traffic simulator; default `../sunset-demo/traffic/.identities.json` |
| `GITHUB_TOKEN` | optional, `gh auth token` |

## Commands

| Command | What it does |
|---|---|
| `sunset doctor [--json]` | Checks env vars, Flagsmith API, keys, experiments access, warehouse and Node |
| `sunset list [--json]` | Experiments with status, primary metric, enrolled identities and the leading variant |
| `sunset init [--force]` | Writes `sunset.config.json` with the default verdict thresholds |
| `sunset assess <experiment> [--refresh] [--json]` | Deterministic verdict for one experiment (read-only) |
| `sunset close <experiment> [--dry-run] [--offline] [--refresh] [--json] [--repo <path>] [--no-cleanup]` | Memo → plan → you approve → ship the winner in Flagsmith → verify → code cleanup PR |
| `sunset clean <experiment> [--plan <id>] [--repo <path>] [--dry-run]` | Code only, from the approved plan: codemod → typecheck/tests/build → pull request |
| `sunset finalize <experiment> [--plan <id>]` | After the PR is merged: no code reads the flag any more → archive it in Flagsmith |
| `sunset approve <planId> [--offline] [--json] [--repo <path>] [--no-cleanup]` | Executes a proposed plan (e.g. from an agent): re-check → you type the winner → ship → verify → cleanup PR |
| `sunset plans [--json]` | Saved plans with their status (pending, approved, expired, stale) |
| `sunset mcp install [--client claude-code\|cursor\|vscode]` | Prints how to register the MCP server (changes nothing) |

### `sunset assess`

`<experiment>` is an id, a name or a flag name. If several match, you pick one (in a terminal) or it
fails and lists them (non-interactive / `--json`).

- Reads the **cached** results by default. `--refresh` asks Flagsmith to recompute, then waits up to
  90 s for a new `as_of`. Refresh is rate-limited per experiment (~5 min): on "too soon" it uses the
  cached results and prints "results as of …".
- Prints the scorecard, guardrails, every check (✓ pass · ⚠ warn · ✗ fail · – skip, measured vs
  threshold), the verdict and a text preview of what `close` would do. Nothing is changed.
- Saves the snapshot to `.sunset/snapshots/<id>-<timestamp>.json`.
- `--json` prints `{ verdict, snapshot }`, validated by `assessmentSchema` (exported from
  `@sunset/core` with `verdictSchema` and `experimentSnapshotSchema`). Errors: `{ "error": "…" }`.

**Exit codes** (same with `--json`):

| Code | Meaning |
|---|---|
| 0 | `SHIP <variant>` or `KEEP_CONTROL`: a decision is ready |
| 2 | `KEEP_RUNNING`: not enough data or inconclusive |
| 3 | `INVESTIGATE`: sample ratio mismatch, quarantine, or the winner breaks a guardrail |
| 1 | error (unknown/ambiguous experiment, bad config, Flagsmith unreachable) |

### `sunset close`

Finishes an experiment whose verdict is `SHIP` or `KEEP_CONTROL`. The order is fixed:

1. **Verdict**: same as `assess` (cached results; `--refresh` to recompute).
2. **Decision memo**: code renders every number; the LLM (Groq, or Ollama with `--offline`) writes
   only the prose, which is validated (see Limitations). On any LLM problem the template is used and
   one dim line says why. Saved to `.sunset/memos/<id>-<timestamp>.md`.
3. **Plan**: reads the flag's live state, shows **before → after** per scope (environment default,
   experiment cohort) and the numbered steps with the exact API calls. Saved to
   `.sunset/plans/<id>.json`; it expires after 30 minutes. `--dry-run` stops here.
4. **Approval**: you **type the winner** (e.g. `buy_now`). Anything else or Ctrl+C → "Nothing was
   changed". There is no `--yes`, and without a terminal `close` refuses.
5. **Ship** (the order Flagsmith v2.294 forces):
   - *freeze*: re-reads the snapshot and the flag; stops before any write if the snapshot hash, the
     flag state or the experiment status changed since you approved;
   - `PATCH …/experiments/{id}/rollout/`: the experiment cohort → winner 100%;
   - `POST …/experiments/{id}/complete/`, right after. The second or so between the two can
     record a handful of extra exposures, all for the winner;
   - `PATCH /api/__future__/environments/{env}/features/{id}/`: environment default → winner 100%
     (PATCH, never PUT; every option listed once).
6. **Verify**: evaluates the flag with the server key for 50 random identities (transient, not
   stored) + up to 50 simulated ones. All must get the winner's value: "✓ 100/100 identities now get
   buy_now". Any mismatch is a loud failure listing the identities and the flag's state.

Writes are never retried and nothing is rolled back (`complete` can't be undone): on a failure,
`close` prints what went through, the failed request, the current state and the manual fix.

**Already completed experiments** are not "rescued": Flagsmith rejects a rollout after `complete`
and its API can't change the experiment's segment override. `close` shows which scopes don't serve
the winner yet, the fix in the Flagsmith UI, changes nothing and exits 1.

**Audit log** `.sunset/audit.jsonl`: one line per approval/decline (with what was typed), freeze,
write (method, path with the environment key as `{env}`, body, HTTP status, flag state after) and
verification. Keys are never written.

| Exit | Meaning |
|---|---|
| 0 | shipped and verified, or `--dry-run` with a plan |
| 2 / 3 | verdict `KEEP_RUNNING` / `INVESTIGATE`: memo only, nothing changed |
| 1 | error, declined, already completed, a write or the verification failed |

`--json` prints `{ dryRun, verdict, memo, plan, approved, result, exitCode }` on stdout; prompts and
progress go to stderr.

### Code cleanup (`close` step 7, `sunset clean`, `sunset finalize`)

The winner always comes from the **approved plan** (`.sunset/plans/<id>.json` with an `approve`
entry in the audit log), never from a new assessment: after a ship the experiment's allocations are
100/0/0, so re-assessing would be meaningless. `assess` on a completed experiment prints
"Closed: shipped buy_now on <date> (plan <id>)" and the cleanup status (exit 0), or "Completed
outside SunSet: no verdict" (exit 2). No approved plan → `clean` refuses.

1. **Preconditions** in the app repo (`--repo`, else `targetRepo`, else `../sunset-demo`): clean
   tree, a GitHub `origin`, on the default branch and level with origin.
2. **Codemod** (ts-morph, the repo's tsconfig) on branch `sunset/<flag>-ship-<winner>`: resolves
   every read of the flag (`useExperiment`, `getExperimentFlag`, `getValue`, `hasFeature`,
   `getAllFlags()[k]`, `useFlags([k])`, bindings and destructuring) to the winner; keeps the live
   branch of `if`/ternary/`&&`/`switch`, indexes variant maps (by key or value), removes exposure
   calls and what this made unused (bindings, imports, declarations, files under `src/`). Prettier
   on touched files only. Anything it doesn't understand is **reported with file:line, never
   edited**. `trackEvent` conversions are kept and listed. Comments that still mention a removed
   variant are listed as **comments to review** (never rewritten).
3. **Verify gate**: `verify.commands` from `sunset.config.json` (default `npm run typecheck`,
   `npm test -- --run`, `npm run build`, `verify.timeoutSec` 300). The first failure stops it:
   **no PR**, the commit stays on the local branch, the output tail is shown.
4. **Pull request**: one commit (the repo's git identity), push, labels `sunset` and
   `experiment-cleanup`, body (rendered to `.sunset/prs/<plan>.md` first): verdict, evidence,
   Flagsmith writes + "100/100 verified", cleanup summary, comments to review, gate timings, audit
   trail, the memo. Merging it is human gate #2. GitHub token: `GITHUB_TOKEN`, else `gh auth token`.
5. **`finalize`**: PR not merged → exit 2. Merged → pulls the default branch (`--ff-only`), re-scans
   it (must find 0 reads, else exit 1), archives the flag (`PATCH projects/{pid}/features/{id}/`
   `{"is_archived": true}`) and prints the time saved (the manual path is an estimate).

### Verdict rules

Pure and deterministic: the same snapshot and config give the same verdict and `snapshotHash`. Any
missing or odd data leads away from SHIP. Precedence: INVESTIGATE → KEEP_RUNNING → SHIP →
KEEP_CONTROL. Thresholds live in `sunset.config.json` (`sunset init`):

| Key | Default | Used by |
|---|---|---|
| `shipProbability` | 0.95 | chance to win needed to SHIP (and the 95% CI must exclude 0) |
| `controlWinsProbability` | 0.05 | every treatment at or below this → KEEP_CONTROL |
| `srmPValue` | 0.001 | SRM p below this → INVESTIGATE |
| `maxQuarantinedShare` | 0.01 | identities that saw several variants |
| `minIdentitiesPerVariant` / `minConversionsPerVariant` | 50 / 5 | below → KEEP_RUNNING |
| `guardrailBreachProbability` / `guardrailWarnProbability` | 0.95 / 0.80 | P(worse) on a guardrail |
| `requireGuardrailData` | false | guardrail without enough data blocks SHIP |
| `maxCiWidth` | 1.0 | CI wider than 100 points → "estimate is imprecise" (warn) |
| `minDays` / `maxDays` | 7 / 28 | short runtime warns; inconclusive at `maxDays` → KEEP_CONTROL |
| `primaryMetric` | – | metric name; else the first linked metric with an increase/decrease goal |
| `simulatedTraffic` | false | the memo states that the traffic is simulated (never changes the verdict) |
| `targetRepo` | `../sunset-demo` | app repo the cleanup works on (relative to the config file) |
| `verify.commands` / `verify.timeoutSec` | typecheck, test, build / 300 | the verify gate before a PR |

### Limitations

- **SRM is computed by SunSet** (chi-squared of results per variant vs the rollout allocations):
  Flagsmith returns no SRM p-value for experiments created in the UI.
- With 2+ treatments the best one by chance to win is the candidate, with **no multiple-comparison
  correction**.
- Flagsmith has no "primary metric" marker; set `primaryMetric` if link order isn't right.
- For lower-is-better metrics, chance to win is taken as P(better) and lift/CI as raw
  `(treatment − control) / control`. If the two disagree the verdict stalls (KEEP_RUNNING), it never
  ships. Not yet confirmed against a live lower-is-better result.
- Small samples give wide intervals; they warn but don't block.
- **Decision memo:** the LLM writes prose only. Every number in it must appear in the evidence
  (±0.1, or the same value rounded), the verdict wording must match, and with any caveat it may not
  call the hypothesis confirmed; otherwise the built-in template is used. Numbers written as words
  ("seven days") aren't checked.
- **Codemod:** TS/JS + React; string flag values only. A comparison with a literal that isn't a
  variant value or key is refused (a typo stays unhandled). Values passed to functions, stored in
  state/objects or passed as props are reported, not edited. Exported bindings are never removed.

## Development

```sh
npm run build     # tsc -b (project references)
npm test          # vitest
npm run rebrand   # propagate brand.json everywhere
```

## License

MIT
