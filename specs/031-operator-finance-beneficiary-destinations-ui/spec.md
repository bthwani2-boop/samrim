# Feature Specification: Operator Finance Beneficiary Destinations Workspace

**Feature Branch**: `codex/runtime-acceptance-20261209`
**Created**: 2026-12-09
**Status**: Complete
**Owner Issue**: `#4` (المستحقات والتسوية)

## Scope

1. Add `/finance/beneficiary-destinations` to the single canonical Operator route owner (`operator-routes.ts`) and `router.tsx`.
2. Implement `beneficiary-destination-review.tsx` and `beneficiary-destination-form.tsx` in `apps/control-panel/src/features/finance/` backed by `@bthwani/wlt` `createBrowserFinanceBeneficiaryDestination` (`read` and `record`).
3. Update `apps/control-panel/app/(workspace)/finance/page.tsx` to provide direct Store-scoped entry forms for Commission Receivables (`/finance/merchant-commission-receivables`) and Beneficiary Receiving Destinations (`/finance/beneficiary-destinations`).
