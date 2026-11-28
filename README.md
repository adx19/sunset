<!-- brand:start -->
# SunSet

> Agents propose; only humans ship.
<!-- brand:end -->

**Everyone automates starting experiments. SunSet automates finishing them: decide, ship, and delete
the losing code, with a human approving every change.**

Built for Toggle Wars (Flagsmith Experimentation Hackathon), Track 02.

> 🎬 **Demo video:** https://youtu.be/j_DJq4f6U_k

## The problem

- Finishing an A/B test is manual: read the stats, roll out the winner, complete the experiment, set the flag default, delete the losing code, archive the flag.
- Flagsmith's results page tells you to "Consider rolling out" the winner, and then you do it all by hand.
- So experiments stay "running" for months and flag debt piles up in the code.
- Flagsmith's own MCP server is read-only by design: agents can't safely ship.
- SunSet does the whole finish, and an agent can only *propose* it. A human approves.

## How it works

```mermaid
flowchart LR
  A[assess<br/>deterministic verdict] --> M[memo<br/>LLM prose, validated]
  M --> G1{{approve<br/>human types the winner}}
  G1 --> S[ship<br/>rollout → complete → default]
  S --> V[verify<br/>100 identities via SDK]
  V --> C[codemod<br/>ts-morph removes losers]
  C --> VG[verify gate<br/>typecheck · tests · build]
  VG --> PR[pull request]
  PR --> G2{{merge<br/>human gate #2}}
  G2 --> F[finalize<br/>archive the flag]
```

`npx sunset close <experiment>` runs everything up to the PR; `npx sunset finalize <experiment>`
archives the flag once you've merged it. An AI agent can do the first two steps through the MCP
server and hand you a plan ID. Only `npx sunset approve <planId>`, run by a human, ships it.

## Safety model

- **Deterministic verdicts.** Code applies fixed rules to Flagsmith's own statistics. The same data and config always give the same verdict and the same hash. The LLM never decides.
- **LLM prose only, validated.** Code renders every number. The LLM writes four prose fields, and every number in them must appear in the evidence. They must also agree with the verdict and can't call a hypothesis "confirmed" while any caveat stands. Otherwise SunSet uses the template.
- **Two human gates.** (1) You type the winner's name in a terminal (no `--yes`, and it refuses without a TTY). (2) You merge the pull request.
- **No MCP write tools.** The MCP server has four tools: list, assess, propose and get plan. None of them can write to Flagsmith, git or GitHub.
- **Staleness check.** Before the first write, SunSet re-reads the snapshot and flag state. If the verdict, winner, flag state or status changed, it stops. Plans expire after 30 minutes.
- **Post-ship verification.** 100 identities are evaluated with the server SDK, and every one must get the winner. A mismatch is a loud failure.
- **Audit log.** `.sunset/audit.jsonl` records every approval (with what was typed), every write (path, body, HTTP status, state after) and every verification. Keys are scrubbed. The log is included in the PR.

## Quickstart

You need Node 20+, Docker, git and, to open the PR, the GitHub CLI (`gh auth login`) or a token.
Optional: a Groq API key for the memo (it falls back to a template without one).

### 1. Clone both repos side by side

To get the cleanup PR, **fork** `sunset-demo` first and clone your fork. Without a fork you can
still preview the code cleanup as a dry run (step 7).

```sh
git clone https://github.com/adx19/sunset.git
git clone https://github.com/<you>/sunset-demo.git     # your fork (or adx19/sunset-demo)
```

`sunset-demo`'s `main` already contains our merged cleanup PRs. The `baseline` tag is the shop
*before* the experiment was finished. Start from it:

```sh
cd sunset-demo
git reset --hard baseline
git push --force origin main     # fork only: your PR will target this main
cd ..
```

### 2. Start Flagsmith (v2.294.0, pinned) and set it up once

```sh
docker compose -f sunset/infra/docker-compose.yml up -d   # wait until http://localhost:8000 loads
```

The stack uses ports 8000/8001 and a container named `flagsmith_postgres`. Stop any other Flagsmith
first. Then, in http://localhost:8000:

1. **Sign up** (the first user becomes the admin). Create an organisation and a project. It comes with a *Development* environment, which is the one used below.
2. **Warehouse:** Environment Settings → Warehouse → *Flagsmith database (PostgreSQL)*, events URL `http://localhost:8000/api/`.
3. **Metrics:** create `purchase` (event `purchase`, occurrence, direction up) and `refund_request` (event `refund_request`, occurrence, direction down).
4. **Flag:** create `checkout_button` with the value `Checkout`. Then use *Create A/B/n Test* to add two variations **in this order**: `Buy now - free shipping`, then `1-click buy`. Keep the auto-generated keys `Variant_1` and `Variant_2`. The demo code compares these exact values.
5. **Experiment** on `checkout_button`. Setup: any name, plus a hypothesis (required). Rollout: 100% of identities, equal split. Measurement: link `purchase` **first** (it becomes the primary metric) and set it to increase. Link `refund_request` as a guardrail that should not increase. Then **Launch**.
6. **Keys:** Organisation Settings → API Keys → create an *admin* key. Development → SDK Keys → copy the client-side key and create a server-side key. Note the project ID in the URL (`/project/<id>/…`).

### 3. Configure, build, check

macOS / Linux:

```sh
cd sunset
cp .env.example .env                      # fill in the keys from step 2.6
cp ../sunset-demo/.env.example ../sunset-demo/.env   # VITE_FLAGSMITH_ENVIRONMENT_KEY + FLAGSMITH_SERVER_KEY
npm install && npm run build
npm --prefix ../sunset-demo install
npx sunset doctor                         # all checks must pass
```

Windows (PowerShell):

```powershell
cd sunset
Copy-Item .env.example .env
Copy-Item ..\sunset-demo\.env.example ..\sunset-demo\.env
npm install; npm run build
npm install --prefix ..\sunset-demo
npx sunset doctor
```

Run `npx sunset` from the `sunset` folder: it reads `.env` and `sunset.config.json` from there. The
committed config is already set up for the demo (`simulatedTraffic: true`), so you don't need
`npx sunset init` here (it would refuse to overwrite it). Optional shortcut:
`npm link -w packages/cli` lets you type `sunset …` instead of `npx sunset …`.

### 4. Send simulated traffic

```sh
npm --prefix ../sunset-demo run simulate               # 1500 identities, "SIMULATED TRAFFIC"
```

### 5. Assess

```sh
npx sunset list
npx sunset assess checkout_button --refresh             # → SHIP buy_now (exit 0)
```

### 6. Close (ship + cleanup PR)

```sh
npx sunset close checkout_button
```

Read the memo and the before → after table, then type `buy_now`. SunSet ships the winner, verifies
100/100 identities, removes the losing code on a branch, runs typecheck/tests/build and opens a PR on
your fork. Review it, merge it, then:

```sh
npx sunset finalize checkout_button                     # no code reads the flag → archive it
```

### 7. No fork / no GitHub?

```sh
npx sunset close checkout_button --dry-run              # memo + plan, nothing changed
npx sunset close checkout_button --no-cleanup           # ship + verify, no code changes
npx sunset clean checkout_button --dry-run              # then: codemod preview of the approved plan, no branch/PR
```

`--offline` uses a local Ollama (`qwen2.5-coder:7b`, 120 s timeout) for the memo instead of Groq. Its prose is
validated like Groq's; if it is rejected or too slow, the template memo is used and the flow goes on. Flagsmith is
local, so with no network at all `close --offline --no-cleanup` ships and verifies; run `npx sunset clean <flag>`
once GitHub is reachable.

## Commands and exit codes

| Command | What it does | Exit codes |
|---|---|---|
| `npx sunset doctor [--json]` | Env vars, Flagsmith API, keys, experiments access, warehouse, Node | 0 all pass · 1 a check failed |
| `npx sunset list [--json]` | Experiments with status, primary metric, enrolled, leading variant | 0 · 1 error |
| `npx sunset init [--force]` | Writes `sunset.config.json` with the default thresholds | 0 written · 1 exists |
| `npx sunset assess <experiment> [--refresh] [--json]` | Deterministic verdict, read-only | 0 SHIP/KEEP_CONTROL · 2 KEEP_RUNNING · 3 INVESTIGATE · 1 error |
| `npx sunset close <experiment> [--dry-run] [--offline] [--refresh] [--json] [--repo <path>] [--no-cleanup]` | Memo → plan → you type the winner → ship → verify → cleanup PR | 0 shipped + verified (or dry run) · 2/3 verdict not closable · 1 error/declined/completed |
| `npx sunset approve <planId> [--offline] [--json] [--repo <path>] [--no-cleanup]` | Executes a proposed plan (e.g. from an agent): re-check → you type the winner → ship → verify → PR | 0 shipped · 1 refused/declined/error |
| `npx sunset plans [--json]` | Saved plans: pending, approved, expired, stale | 0 · 1 error |
| `npx sunset clean <experiment> [--plan <id>] [--repo <path>] [--dry-run]` | Code only, from the approved plan: codemod → verify gate → PR | 0 PR opened (or dry run) · 1 gate failed/error |
| `npx sunset finalize <experiment> [--plan <id>]` | After the PR is merged: re-scan finds no reads → archive the flag | 0 archived · 2 PR not merged · 1 error |
| `npx sunset mcp install [--client claude-code\|cursor\|vscode]` | Prints how to register the MCP server (changes nothing) | 0 · 1 unknown client |

`<experiment>` is an id, a name or a flag name (ambiguous → you pick in a terminal, or an error with
`--json`). `--json` prints one JSON document on stdout; prompts and progress go to stderr.
Results are cached. `--refresh` asks Flagsmith to recompute them (rate-limited to about once per
5 min per experiment; when it's too soon, the cached results are used and labelled).

**What `close` writes, in the order Flagsmith v2.294 forces:**
`PATCH …/experiments/{id}/rollout/` (cohort → winner 100%) → `POST …/experiments/{id}/complete/` →
`PATCH /api/__future__/environments/{env}/features/{id}/` (environment default → winner 100%).
Writes are never retried, and nothing is rolled back. On a failure `close` prints what went
through, the failed request, the current state and the manual fix. An experiment that is already
completed is not "rescued": `close` shows which scopes don't serve the winner yet and how to fix them
in the UI, then changes nothing.

Local files: `.sunset/snapshots/`, `memos/`, `plans/` (30-min expiry), `prs/`, `audit.jsonl`.

## Use SunSet from your AI agent (MCP)

```sh
npx sunset mcp install --client claude-code   # prints the exact command with your absolute path
claude mcp add sunset -- node <repo>/packages/mcp/dist/index.js
```

Cursor / VS Code: `--client cursor|vscode` prints the JSON for `.cursor/mcp.json` /
`.vscode/mcp.json`. The server reads `.env` from this repo (env vars set by the client win), so no
keys go into the client config.

Then ask: _"Which of my Flagsmith experiments are ready to close?"_ The tools are
`sunset_list_experiments`, `sunset_assess_experiment`, `sunset_get_plan` (read-only) and
`sunset_propose_close`. That last one saves a plan and runs the codemod as an in-memory dry run (no
Flagsmith write, no file, branch or PR). Every proposal ends with
`npx sunset approve <planId>` (expires in 30 min). A human runs it in a terminal: it re-checks the
data (and refuses if the verdict changed), asks you to type the winner, then ships, verifies, cleans
up and opens the PR. Experiment names, hypotheses and metric names come back in fenced `data`
blocks, and the agent is told to treat them as data, not instructions.

## Verdict rules and thresholds

Precedence: **INVESTIGATE → KEEP_RUNNING → SHIP → KEEP_CONTROL**. Missing or odd data always leads
away from SHIP.

| Verdict | When |
|---|---|
| `INVESTIGATE` | sample ratio mismatch (χ² p < `srmPValue`, computed by SunSet), quarantined share > `maxQuarantinedShare`, or the would-be winner breaks a guardrail |
| `KEEP_RUNNING` | no results yet, a variant below the sample minimums, or inconclusive and younger than `maxDays` |
| `SHIP <variant>` | primary metric chance to win ≥ `shipProbability`, 95% CI excludes 0 in the good direction, no guardrail breached |
| `KEEP_CONTROL` | every variant ≤ `controlWinsProbability`, or still inconclusive after `maxDays` (simplest code wins) |

Each verdict comes with 9 checks (pass/warn/fail/skip, measured vs threshold): results-available,
srm, quarantine, sample-size, primary-winner, precision, control-wins, guardrails, duration.
Thresholds live in `sunset.config.json`:

| Key | Default | Used by |
|---|---|---|
| `shipProbability` | 0.95 | chance to win needed to SHIP (and the 95% CI must exclude 0) |
| `controlWinsProbability` | 0.05 | every treatment at or below this → KEEP_CONTROL |
| `srmPValue` | 0.001 | SRM p below this → INVESTIGATE |
| `maxQuarantinedShare` | 0.01 | identities that saw several variants |
| `minIdentitiesPerVariant` / `minConversionsPerVariant` | 50 / 5 | below → KEEP_RUNNING |
| `guardrailBreachProbability` / `guardrailWarnProbability` | 0.95 / 0.80 | P(worse) on a guardrail |
| `requireGuardrailData` | false | a guardrail without enough data blocks SHIP |
| `maxCiWidth` | 1.0 | CI wider than 100 points → "estimate is imprecise" (warn) |
| `minDays` / `maxDays` | 7 / 28 | short runtime warns; inconclusive at `maxDays` → KEEP_CONTROL |
| `primaryMetric` | – | metric name; else the first linked metric with an increase/decrease goal |
| `simulatedTraffic` | false | the memo says the traffic is simulated (never changes the verdict) |
| `targetRepo` | `../sunset-demo` | app repo the cleanup works on (relative to the config file) |
| `verify.commands` / `verify.timeoutSec` | typecheck, test, build / 300 | the verify gate before a PR |

## Supported code patterns and limitations

The codemod (ts-morph) resolves every read of the flag to the winner:
`useExperiment(k)` / `getExperimentFlag(k)` / `getFlag(k)` (`.value`, `.variant`, `.enabled`),
`getValue(k)`, `hasFeature(k)`, `getAllFlags()[k]`, `useFlags([k]).k`, plus const bindings and
destructuring. It keeps the live branch of `if`, ternaries (JSX too), `&&` and `switch`, and indexes
variant maps (`variants[value]`). It then removes exposure calls and whatever that made unused:
bindings, imports, declarations and files under `src/`. `trackEvent` conversions are kept and
listed. Comments that still name a removed variant are listed for review and never rewritten.
**Anything it doesn't understand is reported with file:line and never edited.**

Limitations:

- **TS/JS (+ React) only**, string flag values only. Values passed to functions, stored in state or objects, or passed as props are reported, not edited. Exported bindings are never removed.
- **Multiple comparisons:** with 2+ treatments the best by chance to win is the candidate, with no multiple-comparison correction.
- **Rollout → complete window:** for the second or so between the rollout PATCH and complete, a handful of extra exposures can be recorded, all for the winner.
- **No automatic rollback:** `complete` can't be undone. A failed step stops and prints the manual fix.
- SRM is computed by SunSet, because Flagsmith returns none for experiments created in the UI. Flagsmith has no "primary metric" marker, so set `primaryMetric` if the link order is wrong.
- For lower-is-better metrics, chance to win is P(better) and lift/CI are raw `(t − c) / c`. If they disagree, the verdict stalls (KEEP_RUNNING) and never ships. This isn't confirmed yet against a live lower-is-better result.
- Memo numbers written as words ("seven days") aren't checked.

## Built with

- Self-hosted **Flagsmith v2.294.0** with **Experimentation** (events in its own Postgres)
- Flagsmith **Admin API** (experiments, results, rollout, complete, metrics, features) and the **experimental flag API** (`/api/__future__/…/features/{id}/`)
- Flagsmith **SDKs**: `@flagsmith/nodejs` (post-ship verification, traffic simulator) and `@flagsmith/flagsmith` React (demo shop)
- **TypeScript** (strict, ESM), npm workspaces, commander + @clack/prompts, zod, vitest
- **ts-morph** (codemod), Prettier, simple-git + Octokit (PRs)
- **MCP TypeScript SDK** (propose-only server)
- **Groq** (`openai/gpt-oss-120b`) or **Ollama** (`qwen2.5-coder:7b`, `--offline`) through the OpenAI SDK

## Configuration

| Variable | Where to get it |
|---|---|
| `FLAGSMITH_API_URL` | `http://localhost:8000/api/v1/` (keep the trailing slash) |
| `FLAGSMITH_ADMIN_API_KEY` | Organisation Settings → API Keys → admin key |
| `FLAGSMITH_ENVIRONMENT_KEY` | Development → SDK Keys → client-side key |
| `FLAGSMITH_SERVER_KEY` | Development → SDK Keys → server-side key |
| `FLAGSMITH_PROJECT_ID` | `/project/<id>/…` in the UI URL |
| `GROQ_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL` | optional, memo LLM (Groq by default) |
| `LLM_TIMEOUT_MS` | optional, default 20000 (120000 for Ollama / `--offline`) |
| `VERIFY_IDENTITIES_FILE` | optional, default `../sunset-demo/traffic/.identities.json` |
| `GITHUB_TOKEN` | optional, else `gh auth token` |

## Development

```sh
npm run build       # tsc -b (project references)
npm test            # vitest
npm run typecheck   # also scripts/
npm run rebrand     # brand.json → everywhere
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT, see [LICENSE](LICENSE).
