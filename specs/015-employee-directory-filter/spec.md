# Employee directory — Recorded employment end-date filter

Derived EMPLOYEE_HR scope under [HR](../../governance/hr.md) and [safety](../../governance/safety.md). Existing company HR grants and Merchant employer scopes remain unchanged.

- AC1: Optional endState=NO_END_DATE or HAS_END_DATE on both employee list routes; absent means all. Reject unsupported, duplicate, empty, unknown and mixed detail/mutation selectors. A recorded date does not infer active/terminated status.
- AC2: DSH filters inside verified employer transaction before 30+1 cursor paging; stable UUID order, no cross-employer disclosure/writes, unchanged expiry/revocation.
- AC3: Existing SDK verifies returned endDate against requested filter; preserve continuation, unfiltered callers and no-store.
- AC4: Operator/Merchant expose explicit labels, reset paging on filter change, preserve filter on continuation/refresh, hide denied/stale data. No automatic permission or lifecycle change.
- AC5: Real isolated PostgreSQL positive/negative, 31-row boundary and two employer scopes, direct DSH SDK/app, type/lint, contract and exact source/CI; authenticated runtime and applicable privacy/authorization assessment.

Employment admission/termination and Identity role/session/invitation changes are separate protected owner operations.

## Versioned employee profile correction

- AC6: Company HR and directly owning Merchant may correct display name, department and job title for an existing employee in their verified employer. Start/end dates, Identity links, access, employer and financial state remain outside this command. Current employee reads expose an exact positive safe-integer profile version.
- AC7: A correction requires the exact expected version, all three normalized profile fields and a bounded nonempty reason. The employee/version is the operation identity. Lock the employee, reject a stale version or unchanged profile, atomically update the profile and append an immutable event with before/after fields, actor, reason and time. Exact replay by the original actor returns the original event even after a later edit; different values, reason or actor cannot reuse that version. No new permission or retained-data migration.
- AC8: Both employer routes expose a bounded newest-first history for the selected employee (exclusive before-version cursor). Cross-employer and missing employee are indistinguishable, revoked HR or Store ownership fails closed; an uncertain result is reconciled using the same employee/version and exact change or fresh owner history, not blind mutation.
- AC9: Native owner contracts, exact generated SDK and existing application transports preserve actor/scope and version. Verify actual isolated PostgreSQL atomicity, history immutability, stale and concurrent changes, lost response replay, revoked authority, foreign employer and no Identity/lifecycle effects. Verify affected authenticated Web/Android and exact CI independently; no production activation.
