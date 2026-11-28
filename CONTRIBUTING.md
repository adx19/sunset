# Contributing

Issues and pull requests are welcome. Keep changes small and focused.

## Setup

Node 20+, Docker (for the local Flagsmith). Follow the README quickstart, then:

```sh
npm install
npm run build       # tsc -b packages/*
npm test            # vitest
npm run typecheck   # also scripts/
npm run format      # prettier
```

## Rules

- **Agents propose; only humans ship.** No change may let an agent or the MCP server write to Flagsmith, git or
  GitHub. Every ship and every cleanup PR goes through a human gate.
- **Verdicts stay deterministic.** The LLM only writes prose, and that prose is validated against the verdict.
- **The product name lives only in `brand.json`.** Code reads `BRAND` from `packages/core/src/brand.ts`; after
  editing `brand.json`, run `npm run rebrand`.
- TypeScript strict, ESM (`.js` in relative imports). Add a test for every bug fix.
- Commit subjects: `<type>: <what was done>`, type ∈ setup, feature, bug fix, refactor, test, docs, chore.
- Never commit secrets: they belong in `.env` (gitignored); keep `.env.example` complete.

## License

By contributing you agree that your contributions are licensed under the MIT License (`LICENSE`).
