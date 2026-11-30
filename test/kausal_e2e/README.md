# Kausal Opaque-Box E2E Test Suite (`test/kausal_e2e/`)

Requirement-driven, 100% offline opaque-box E2E test suite for **Kausal** (product alignment, brand unification, Windows cross-platform compatibility, and release artifact integrity).

## Offline & Isolation Guarantees
- **Zero real LLM calls & zero `.env` / `token.md` access**: Gateway processes spawn with `bun --no-env-file --no-install`, stripped LLM API keys, and an isolated temporary sandbox (`HOME`, `USERPROFILE`, `LOCALAPPDATA`, `APPDATA`, `TMPDIR`, `KAUSAL_DATA_DIR`, `KILLSTATA_DATA_DIR`).
- **Ephemeral ports only (`PORT=0`)**: Mock LLM servers and Gateway processes bind `127.0.0.1:0` and explicitly assert `port !== 3090` (never disturbing any running service on `127.0.0.1:3090`).
- **Read-only `data/*.xlsx` guard**: Pre/post SHA-256 baseline assertions verify `data/did.xlsx`, `data/gf.xlsx`, and `data/test_datasets.xlsx` remain byte-for-byte untouched.
- **Zero bare npm specifiers**: Uses only `bun:test`, `node:*`, and explicit dynamic `import()` of `killstata_harness/apps/web/node_modules/playwright-core/index.mjs`.

## Commands

```bash
# Type-check (offline)
./killstata_harness/node_modules/.bin/tsc --noEmit -p ./test/kausal_e2e/tsconfig.json

# Tier 0: Infrastructure self-test (must pass 100% immediately)
bun --no-env-file --no-install test ./test/kausal_e2e/tier0_infra_selftest.test.ts

# Full suite (Final Milestone Phase 1 gate: Tiers 0-4, zero skips)
bun --no-env-file --no-install test ./test/kausal_e2e/
```

## Dual-Track Tier 0–4 Semantics
- **Tier 0 (`tier0_infra_selftest.test.ts`)**: Proves sandbox isolation, secret stripping, `0o444` cleanup, ephemeral mock LLM HTTP/SSE, Gateway `?token=` cookie auth, headless Chromium rendering, SHA-256-pinned upstream binary allowlist negative guards, and `data/*.xlsx` SHA-256 baseline checks work immediately (`100% PASS`).
- **Tier 1 (`tier1_feature_coverage.test.ts`)**: Happy-path opaque-box contract tests for Feature Areas A (Brand), B (Product Polish, including `T1-B7` `research_packages` end-to-end flow), and C (Windows Compatibility & Packaging).
- **Tier 2 (`tier2_boundary_corner.test.ts`)**: Boundary, corner, and negative/error-path tests across Areas A, B (including `T2-B6` `research_packages` profile/mode/whitelist/refusal guards), and C.
- **Tier 3 (`tier3_cross_feature.test.ts`)**: Pairwise cross-feature combination tests covering `(A,B)`, `(A,C)`, and `(B,C)` (including `T3-7` Playwright browser `approve_packages` approval card & PyPI fallback).
- **Tier 4 (`tier4_acceptance_scenarios.test.ts`)**: End-to-end user acceptance workflows (Browser onboarding, Standard-mode empirical workflow + `package.zip` replay, Windows release audit & leak scan).

All Tier 1–4 assertions run genuinely with zero `test.skip()` masks. Failures prior to M1–M4 landing reflect unimplemented product/packaging deliverables; Final Milestone Phase 1 requires 100% pass across Tiers 0–4.
