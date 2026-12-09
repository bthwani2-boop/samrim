# Feature Specification: WLT Captain Settlement Intake HTTP Routes & SDK

**Feature Branch**: `codex/runtime-acceptance-20261209`
**Created**: 2026-12-09
**Status**: In Progress
**Owner Issue**: `#4` (المستحقات والتسوية)

## Scope

1. Mount `GET /v1/captains/me/settlement-intake` (`getCurrentCaptainSettlementIntake`) reading `wlt.latest_settlement_intakes` for the authenticated Captain.
2. Mount `POST /v1/captains/me/settlement-intake` (`recordCurrentCaptainSettlementIntake`) calling `wlt.record_settlement_intake` (`SECURITY DEFINER`), pinning the Captain's verified destination (`READY_FOR_PAYOUT`) or recording a Finance review request (`FINANCE_REVIEW_REQUEST`) when no verified destination exists.
3. Add OpenAPI schemas/paths, regenerate Identity/WLT operations, add Go unit tests, and add WLT TS SDK readers/writers + unit tests.
