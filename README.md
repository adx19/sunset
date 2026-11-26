<!-- brand:start -->
# SunSet

> Agents propose; only humans ship.
<!-- brand:end -->

Finishes Flagsmith experiments end to end: deterministic verdict → LLM decision memo → human
approval → ship the winner via the Flagsmith API → AST codemod removes the losing code → GitHub PR.

> Status: Phase 2 (verdict engine + `assess`). Built for Toggle Wars (Flagsmith Experimentation Hackathon), Track 02.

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
| `sunset close <experiment> [--dry-run] [--offline] [--refresh] [--json]` | Memo → plan → you approve → ship the winner in Flagsmith → verify |

_Coming in later phases:_ code cleanup + pull request after `close`, `approve`, `finalize`.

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

## Development

```sh
npm run build     # tsc -b (project references)
npm test          # vitest
npm run rebrand   # propagate brand.json everywhere
```

## License

MIT
