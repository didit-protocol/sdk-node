# Didit Node.js SDK (`@didit-protocol/sdk-node`)

Official server-side TS/JS SDK. Binding contract: `docs/DESIGN.md` (byte-identical across all 7 server SDKs; never edit unilaterally).

## Toolchain

pnpm, TypeScript strict, tsup (ESM+CJS+`.d.ts`), vitest, eslint, prettier, knip, publint, attw.
Dev: Node >=22.18. Runtime: Node >=18, Bun, Deno, edge (zero runtime deps, Web APIs only).

## Commands

- `pnpm generate` / `pnpm generate:check` — codegen from `openapi/` & drift check
- `pnpm test` / `pnpm test:coverage` — unit, contract & property tests (90% core gate)
- `pnpm test:live` — sandbox smoke tests (`DIDIT_SANDBOX_API_KEY`)
- `pnpm lint` / `pnpm knip` / `pnpm typecheck` — eslint+prettier, dead-code, strict `tsc`
- `pnpm build` / `pnpm check:package` — tsup bundle + publint + attw
- `pnpm spec-sync` — daily upstream OpenAPI sync

## Boundaries

- **Generated/upstream (never hand-edit):** `src/resources/`, `src/types/`, `tests/generated/`, `api.md`, `CHANGELOG.md`, `openapi/{verification,account,authentication,webhook-vectors}.json`. Edit `codegen/` or `openapi/overlay.json`, then `pnpm generate`.
- **Hand-written core:** `src/core/`, `src/webhooks/`, `src/authentication/`, `src/client.ts`.
- **Cross-SDK parity:** API changes land in `mintlify-docs` OpenAPI first; core/`DESIGN.md` changes ship across all 7 SDKs.
- **Releases:** Conventional commits; merging `release-please` PR publishes to npm. Never tag/publish by hand or commit secrets.
