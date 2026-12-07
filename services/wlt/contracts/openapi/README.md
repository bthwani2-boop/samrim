# WLT OpenAPI - financial reads and transactional commands

[wlt.openapi.yaml](wlt.openapi.yaml) is the single owner entrypoint.
It defines read and write operations under WLT financial authority.
Common schemas and both security schemes remain in the entrypoint: native opaque sessions and Identity-issued browser owner grants bound to one exact destination, role and operation. Browser grants cover the admitted reads and agreement commands, not arbitrary writes or a broader session. WLT independently verifies current authority, resource scope and command invariants.

The canonical isolated development listener mounts GET operations and all
three agreement POST operations with one scoped read/write runtime principal.
A retained deployment requires the separately authorized runtime transition.

| Path fragment | Operation and scope |
| --- | --- |
| [runtime.yaml](paths/runtime.yaml) | `GET /health`: scoped read/write database admission and Identity/DSH health; no finance readiness claim |
| [wallets.yaml](paths/wallets.yaml) | `GET /v1/wallets/me`: current Customer posted and available balance |
| [wallets.yaml](paths/wallets.yaml) | `GET /v1/captains/me/personal-funding`: current Captain posted personal funding only, not spendable coverage or earnings |
| [wallets.yaml](paths/wallets.yaml) | `GET /v1/wallets/me/transactions`: current Customer bounded funding history |
| [wallets.yaml](paths/wallets.yaml) | `GET /v1/captains/me/personal-funding/transactions`: current Captain bounded personal funding history, not earnings or COD coverage |
| [payment-intents.yaml](paths/payment-intents.yaml) | `GET /v1/wallets/me/order-payment-allocations/{checkoutID}`: current Customer exact allocation/release or explicit absence |
| [commercial-agreements.yaml](paths/commercial-agreements.yaml) | `GET /v1/merchants/stores/{storeID}/commercial-agreement`: current Merchant and DSH-owned Store relation |
| [commercial-agreements.yaml](paths/commercial-agreements.yaml) | `GET /v1/operators/stores/{storeID}/commercial-agreement`: current Finance permission and DSH Store relation |
| [commercial-agreements.yaml](paths/commercial-agreements.yaml) | Isolated `POST /v1/merchants/stores/{storeID}/commercial-agreement/decisions`: exact Merchant consent/refusal |
| [commercial-agreements.yaml](paths/commercial-agreements.yaml) | Isolated `POST /v1/operators/stores/{storeID}/commercial-agreement/decisions`: exact Finance approval/rejection |
| [commercial-agreements.yaml](paths/commercial-agreements.yaml) | Isolated `POST /v1/operators/stores/{storeID}/commercial-agreement/proposals`: record proposed terms with current Finance grant and DSH Store standing |

Protected reads recheck current Identity/DSH scope after reading owner data.
Agreement commands verify current authority and Store standing, bind the
operation to its immutable payload and exact version, and preserve explicit
unknown outcomes. The contract uses exact whole-YER decimal text.
Unknown checkout and another actor's checkout produce the same absence
result. No write is authorized by a read; an agreement decision does not
activate terms, confirm an Order, capture payment or settle funds.

The approved daily read/write target and transition criteria belong to
[engineering governance](../../../../governance/engineering.md#local-development-data-lifecycle).
Run `pnpm check:contracts`. The [Go owner](../../backend/README.md) and
disposable PostgreSQL owner suite establish implementation and integration
evidence separately. Do not recreate retired empty contract fragments or
introduce an alternate contract owner.
