# WLT - Wallet and financial owner

STATUS: IMPLEMENTATION_IN_PROGRESS
OWNER: WLT

WLT is the authoritative read/write financial service. It alone owns wallets,
ledger, fees, commercial agreements, cash custody, payout and settlement.
Identity owns actors, sessions and platform permissions; DSH owns Stores,
Orders and commercial relations. See [finance governance](../../governance/finance.md)
and the [WLT runtime transition decision](../../governance/engineering.md#local-development-data-lifecycle).

## Implemented scope and runtime admission

The [OpenAPI entrypoint](contracts/openapi/wlt.openapi.yaml) defines financial
reads and transactional commands. The [contract guide](contracts/openapi/README.md)
and [SDK guide](clients/README.md) identify their admission boundaries.

- The daily isolated development listener currently mounts five protected
  financial reads and development health. Its restricted database principal
  cannot execute financial commands or access private relations.
- The isolated read/write handler implements Finance proposal creation,
  Merchant consent/refusal and Finance approval/rejection. Disposable
  PostgreSQL integration exercises these commands with a separate restricted
  command principal. Approval is not effective-agreement activation.
- The [SQL baseline](database/schema/) owns immutable funding records,
  balanced ledger projections, commercial agreement proposals/decisions and
  order payment allocations/releases. Posted and available whole YER are
  exact decimal text. Allocation readback is not a captured payment or a
  confirmed Order.
- Synthetic funding/reversal and fixed provider-evidence verification use
  the separately scoped [sandbox](database/sandbox/) and explicit CLI
  commands documented in the [runtime guide](backend/README.md).

The daily read-only listener is an interim deployment boundary, not a
restriction on WLT's business ownership or its approved read/write target.
Admit financial writes through existing authenticated owner commands and
the least-privilege runtime transition, with required contract, grants,
isolated PostgreSQL, concurrency, recovery and financial integrity proof.
Do not grant direct ledger mutation or activate retained-data permissions
without the required authorization.

Source, generated operations, disposable PostgreSQL tests and serving
runtime provenance are independent evidence. No production rail, live
funding, checkout completion, withdrawal, settlement or journey closure is
inferred from the isolated implementation.
