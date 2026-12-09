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

- The canonical isolated development listener mounts the protected
  financial reads and authenticated agreement commands listed in the
  owner OpenAPI contract, plus development health. The agreement commands
  cover Finance proposal creation, Merchant consent/refusal and Finance
  approval/rejection. One restricted runtime principal reads projections and
  executes only the explicit owner-catalog transactional grants. Grant admission
  does not establish financial-effect acceptance. Approval is not
  effective-agreement activation.
- The [SQL baseline](database/schema/) owns one immutable role-scoped
  Customer/Captain personal funding journal and derived balances,
  commercial agreement proposals/decisions and
  order payment allocations/releases. Posted and available whole YER are
  exact decimal text. Allocation readback is not a captured payment or a
  confirmed Order.
- Customer and Captain have separate role-scoped balance and bounded history
  reads over the same journal. Synthetic funding/reversal, durable funding
  intents, Captain financial relationship decisions and fixed provider-evidence
  verification use the separately scoped [sandbox](database/sandbox/) and
  explicit CLI commands documented in the [runtime guide](backend/README.md).
  Captain provider evidence requires an active isolated relationship and
  current DSH standing. These are not serving funding or activation routes;
  personal funding remains distinct from earnings, COD coverage and payout rights.

The fresh baseline and runtime implement the scoped read/write target.
A retained deployment requires separately authorized permission transition
and runtime handoff after contract, isolated PostgreSQL, concurrency,
recovery and financial integrity proof.
Do not grant direct ledger mutation or activate retained-data permissions
without the required authorization.

Source, generated operations, disposable PostgreSQL tests and serving
runtime provenance are independent evidence. No production rail, live
funding, checkout completion, withdrawal, settlement or journey closure is
inferred from the isolated implementation.
