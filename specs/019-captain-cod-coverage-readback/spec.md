# Feature Specification: Captain Physical COD Coverage and Hold Readback

**Status**: Development, issue [#3](https://github.com/bthwani2-boop/bthwani-work-tracking/issues/3)

**Authority**: [Finance — Captain physical COD and exposure](../../governance/finance.md#captain-physical-cod-and-exposure), [Architecture](../../governance/architecture.md), and [Platform](../../governance/platform.md).

## User Scenarios & Testing

1. An authenticated Captain reads `GET /v1/captains/me/cod-coverage` (via opaque native bearer or Identity-issued `BrowserOwnerGrant`) and receives exact whole-YER owner-derived figures: `postedPersonalFundingYer`, `activeCodHoldYer`, `debitedCodYer`, and `availableCodCoverYer`, verified against `postedPersonalFundingYer = activeCodHoldYer + debitedCodYer + availableCodCoverYer`.
2. A Captain with no recorded personal funding receives `0` across all four whole-YER fields in `YER` without fabricating a funding row.
3. An authenticated Captain reads `GET /v1/captains/me/cod-holds/{assignmentID}` for a known assignment ID and receives the exact actor-scoped hold readback (`orderId`, `storeId`, `relationshipRevision`, `orderTotalYer`, `cashYer`, `currency`, `state` in `HELD | RELEASED | DEBITED`), or `{ actorId, assignmentId, hold: null }` when absent or belonging to another Captain.
4. Non-Captain sessions, revoked sessions, wrong browser origins, wrong grants, invalid assignment IDs, query parameters, and request bodies are rejected fail-closed (`400`/`401`/`403`/`405`).
5. The Captain Wallet screen displays live verified WLT COD coverage (`availableCodCoverYer`, `activeCodHoldYer`, `debitedCodYer`) alongside `postedPersonalFundingYer` and funding history on both Web and native transports, preserving expiry/visit isolation and clearly distinguishing COD coverage from earnings, top-up, and withdrawals.

## Requirements

- Extend `services/wlt/contracts/openapi/wlt.openapi.yaml` and `paths/cod-coverage.yaml` with `GET /v1/captains/me/cod-coverage` (`getCurrentCaptainCodCoverage`) and `GET /v1/captains/me/cod-holds/{assignmentID}` (`getCurrentCaptainCodHold`).
- Admit both operations in `services/identity/contracts/openapi/identity.openapi.yaml` for role `captain` / destination `wlt` and regenerate native Go/TS operation policies via `tools/dev/generate-openapi-operations.mjs`.
- Implement owner-side readback in `services/wlt/backend/internal/wallet/cod_coverage_readback.go` querying the already-admitted least-privilege views `wlt.captain_cod_coverage` and `wlt.captain_cod_hold_readback` through `readAdmittedRuntime`, with pre/post Identity verification and exact `math/big` conservation invariants.
- Implement strict TypeScript parsers and native/browser readers in `services/wlt/clients/` (`cod-coverage-readback.ts`, `wallet-read.ts`, `index.ts`).
- Wire `availableCodCoverYer`, `activeCodHoldYer`, and `debitedCodYer` into `apps/captain/src/features/wallet/` (`wallet-native-readers.ts`, `wallet-transport.web.ts`, `wallet-access.ts`, `wallet-screen.tsx`) with fail-closed validation and Arabic RTL presentation.

## Success Criteria

- OpenAPI contract validation (`pnpm run check:contracts`) and operation generator tests pass.
- Identity Go tests and WLT Go unit, HTTP, browser-transport, TLS-grant, and isolated PostgreSQL 18 integration tests pass.
- WLT client and Captain Wallet unit/transport tests pass, plus full workspace `pnpm run check` (biome, knip, typecheck, tests).
