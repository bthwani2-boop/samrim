# Feature Specification: Approve an Order Stage Target

**Status**: Development, issue [#13](https://github.com/bthwani2-boop/bthwani-work-tracking/issues/13)

**Authority**: [Commerce](../../governance/commerce.md#order-scoped-contact-and-operational-exceptions), [Architecture](../../governance/architecture.md), and [Protected effects](../../governance/safety.md#sql-finance-and-migration-protection).

## User Scenarios & Testing

1. An Operator with current Platform Policies and Operations permissions opens Policies, selects a fulfillment mode and stage, reads its current version, and approves target minutes, warning minutes and a reason. DSH creates one immutable approval and the Operator can read it back by version.
2. A replay of the exact command returns the original approval. A reused identity with a changed payload and a fresh command with a stale expected version each receive a distinct conflict. A lost reply retains the original operation ID.
3. A withdrawn or insufficient grant prevents an approval. The authenticated identity is bound to the stored approval and is never chosen by the caller.
4. A confirmed stage entry retains the target effective at its canonical start. A subsequent approval applies to future entries. Existing entries with no approval remain without a target.

## Requirements

- Use the existing DSH scope, append-only storage, locks and authorized read path. DSH supplies the resulting version and effective time.
- Use a separate operation-bound Identity grant for approval. Recheck the actor and permissions after recording and before committing.
- Accept zero as the expected version for the first approval. Preserve exact integer ranges and reject malformed or mismatched scope and content before dispatch.
- Keep live serving permissions and protected records behind their existing owner admission. Use isolated synthetic data for approval and pinning proof.

## Success Criteria

- Each authorized approval produces exactly one attributable version. Replay returns the same version and time after a subsequent approval.
- Rejected, stale and withdrawn commands produce no additional approval. One of two different contenders with the same expected version can commit.
- Owner-backed proof demonstrates stable pins at stage start and Browser proof covers the Policies workflow, permission and conflict states.
