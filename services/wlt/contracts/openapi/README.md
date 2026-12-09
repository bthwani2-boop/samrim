# WLT OpenAPI - financial reads and transactional commands

[wlt.openapi.yaml](wlt.openapi.yaml) is the single owner entrypoint.
It defines read and write operations under WLT financial authority.
The entrypoint owns shared schemas, security schemes and stable component references.
Domain fragments under [paths/](paths/) own their operations and domain-specific
schemas. Follow the executable entrypoint for the current operation inventory;
do not maintain a second handwritten list. Native opaque sessions and Identity-issued
browser owner grants authorize only their exact admitted operations; WLT independently
verifies current authority, resource scope and command invariants.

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
