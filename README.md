<!-- brand:start -->
# SunSet

> Agents propose; only humans ship.
<!-- brand:end -->

Finishes Flagsmith experiments end to end: deterministic verdict → LLM decision memo → human
approval → ship the winner via the Flagsmith API → AST codemod removes the losing code → GitHub PR.

> Status: Phase 1 (scaffold). Built for Toggle Wars (Flagsmith Experimentation Hackathon), Track 02.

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
| `GROQ_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL` | optional, decision memo LLM (Groq or Ollama) |
| `GITHUB_TOKEN` | optional, `gh auth token` |

## Commands

_Coming in later phases:_ `doctor`, `list`, `assess`, `close`, `approve`, `finalize`.

## Development

```sh
npm run build     # tsc -b (project references)
npm test          # vitest
npm run rebrand   # propagate brand.json everywhere
```

## License

MIT
