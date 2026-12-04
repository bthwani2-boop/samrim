# Feature Specification: Durable funding intent and isolated evidence admission

Authority: governance/finance.md CUSTOMER_BALANCE_FUNDING and CAPTAIN_BALANCE_FUNDING; governance/safety.md and engineering.md SQL-01; owner issue #15. Derived specification only.

## User Scenarios & Testing

A synthetic Customer inquiry first reserves the exact logical intent in WLT. Pending, rejected, timed-out or interrupted evidence yields no credit. Reconciliation of the same intent can post once after verified success, even when the first receipt is lost. Direct synthetic and provider-confirmed funding cannot substitute for one another.

## Requirements

- FR1: One immutable WLT intent with stable ID, actor, purpose, provider/reference, evidence kind, exact positive integer YER and creation instant; unique provider reference.
- FR2: Every original journal entry must match its intent; no duplicate effect, cross-role substitution, changed fee replay or mutable history. Reversals match the original.
- FR3: Persist the provider intent before inquiry; revalidate current role/actor/expiry and isolated catalog at each commit. No receipt after lost authority or ambiguous commit.
- FR4: Direct synthetic posting atomically claims and posts its own intent. Provider posting requires an existing provider intent. Unknown evidence leaves the intent unconfirmed and no journal.
- FR5: Private intent and sandbox execution inaccessible to serving role. No real rail, serving funding-write route or production activation.
- FR6: Preserve balance/history, reservations, reversal, gross/net/fee accounting and complete restore coverage.

## Success Criteria

Disposable PostgreSQL proves immutable intent, unique identity/reference, mismatched payload/source denial, pending/timeout retention, concurrent replay, lost receipt recovery, balance and reversal, ACL denial and restore. Verify compatible owner schema transition without implicit Watch DDL. Real provider and active Captain financial relationship remain separate unaccepted scope.

## Assumptions

The existing synthetic provider supports inquiry only. Its reference identifies the isolated operation; WLT derives the stable sandbox intent ID. Unposted means unconfirmed, not proof of failure or payment. Synthetic Captain funding is not active financial relationship authority.

The reference supplied by the trusted isolated test operator is not an admission rule for untrusted production requests. Production must establish the server-owned intent and provider-reference binding before any external effect.
