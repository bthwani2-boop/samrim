# Implementation plan: Order Stage Target Approval

DSH's orders owner already serializes approvals and stage pins. Extend its delivery boundary with one PATCH on the existing scope, an exact Identity browser grant, an authenticated pre-commit recheck, a committed receipt, and baseline-only INSERT rights for the explicit approval fields. Keep ordering, target times, and history with the existing DSH owner and PostgreSQL.

## Constitution check

No new writer of stage history, alternate API or duplicate persistence. Current and historical reads stay available. Live ACL changes and actual shared serving activation are separate protected effects. Test native fresh fixtures, not retained data.

## Research decisions

- Follow [RFC 5789](https://www.rfc-editor.org/rfc/rfc5789.html) for atomic PATCH and use operation identity plus expected-version checking for safe replay.
- Use the existing approval table row as the receipt. A transaction that cannot confirm its commit reports an unknown result and allows exact replay, without treating failure as proof of rollback.
- Preserve the existing read grant and introduce one operation-bound approval grant requiring current Platform Policies and Operations permissions.

## Data and contract

The existing StageTarget is immutable. Approval takes expected version, operation ID, durations and reason; the actor, resulting version and effective timestamp come from the owners. No timestamp input or historical backdating. The executable OpenAPI remains the contract source.

## Quickstart

Run the affected DSH and Identity native tests and verify the contract generator. Exercise authorization, replay and stage pins in isolated PostgreSQL, then exercise the permission-scoped UI in Chrome.
