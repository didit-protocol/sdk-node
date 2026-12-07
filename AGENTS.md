# Didit Node.js / TypeScript SDK (`@didit-protocol/sdk-node`)

Official server-side SDK (released 1.0.0, 2026-10-29). Binding contract: `docs/DESIGN.md` (kept byte-identical across all 7 server SDKs via cross-repo SHA-256 check — never edit unilaterally).

## Toolchain

pnpm, TypeScript strict, tsup (ESM + CJS + `.d.ts`), vitest, eslint, prettier, knip, publint, attw.
Dev needs Node.js >=22.18; package targets Node.js >=18, Bun, Deno, edge (zero runtime deps, Web APIs only).

## Commands

- `pnpm install` — install dependencies
- `pnpm generate` / `pnpm generate:check` — regenerate from `openapi/` or fail on drift
- `pnpm test` / `pnpm test:coverage` — unit & contract tests (no network; 90% core gate)
- `pnpm test:live` — live sandbox smoke tests (`DIDIT_SANDBOX_API_KEY`)
- `pnpm lint` / `pnpm format` — eslint, prettier; `pnpm knip` — dead-code check
- `pnpm typecheck` — `tsc` strict (full repo + Node-free `tsconfig.build.json`)
- `pnpm build` / `pnpm check:package` — tsup bundle + publint + attw
- `pnpm spec-sync` — daily upstream OpenAPI sync

## Boundaries & Process

- **Never hand-edit:** `src/resources/`, `src/types/`, `tests/generated/`, `api.md`, `CHANGELOG.md`, `openapi/{verification,account,authentication,webhook-vectors}.json`. Change `codegen/` or `openapi/overlay.json`, then run `pnpm generate`.
- **Hand-written core:** `src/core/`, `src/webhooks/`, `src/authentication/`, `src/client.ts`.
- **Cross-SDK parity:** API changes land in `mintlify-docs` OpenAPI first (`spec-sync`). Core / `docs/DESIGN.md` changes ship identically across all 7 server SDKs.
- **Releases:** Conventional commits; merging the `release-please` PR publishes to npm via trusted publishing. Never tag/publish by hand or commit secrets/customer data.
