# Implementation plan — Owner-backed catalog import and review

Derived from [spec.md](spec.md) and [catalog governance](../../governance/catalog.md). Reconcile current implementation, contracts and evidence before editing; keep one DSH writer.

## Bounded review and recovery

1. Use Merchant catalog-import, catalog-pages, merchant-private-catalog and existing direct DSH SDK. Reuse verified traversal, pre-file permission, scope and cancellation. Verify multi-page matches, repeated cursors, invalid/duplicate rows and no partial result.
2. Keep conflict counts, exact comparison values, filters and row identity. Use existing generation/actor/Store proof for first read, switches, failure and control withdrawal; test overlap, cancellation, ordinary filter, revocation and retry.
3. Reuse draft edit/recovery for explicit unique inactive match, exact values and canonical name. Verify version, stable operation identity, eligibility and acknowledgment. No automatic dispatch or second write path.
4. For compatible CSV use complete unfiltered traversal, same normalization/eligibility rules and existing Web/Android delivery. Preserve reports; exclude unsafe/ambiguous names instead of transforming identity. Reuse existing CatalogExport/CatalogImport and owner-confirmed refresh within verified Inventory.

## Owner completion and dependencies

1. Reconcile Product/Variant/Offer identity and category/identifier constraints in the existing DSH registry. Verify compatible scope, composite Offer references and retained identities before shared references. Baseline-first fresh SQL; retained-data transition separately authorized.
2. Reuse transaction-scoped create/edit writers, scope lock and current grant checks. Explicit manifest disposition binds operation/row; absent disposition preserves compatible hold. Creation receipt binds created Offer/version, edit receipt preserves immutable audit. Recheck resolver under lock; no nested transaction/HTTP in row processor or duplicate effect.
3. Reuse bounded preflight/decoder and traversal. Evaluate actual XLSX tooling, pinned dependency necessity, license/security and decompression bounds; no donor engine copy. Preserve bytes, rows, exact values and explicit dispositions. Verify strict owner result and compatible contract and direct owner SDK.
4. Use canonical publication/Offer writer with eligibility, version, Customer browse/cart/checkout, reservations and concurrency. Media metadata/rights belong to DSH; storage adapter remains constrained.
5. Verify affected Go, real isolated PostgreSQL/Identity, direct owner SDK/component, contracts, uncached Nx/type/lint, coverage/quality and authorized Web/Android. Include denial/interrupt/replay, material technical risk assessment and exact delivery/CI per AGENTS.md. Do not declare extended capability complete without applicable AC13–20 proof.

### Product scope and offer eligibility

- Keep the canonical Product, Variant and Offer tables. An existing Store-owned Product remains `STORE_SCOPED` with its original Store and identity. A `SHARED` Product has a vertical instead of a Store owner. Each Offer keeps its Store, price, inventory, availability and version. Require the exact Variant–Product pair in both scopes, same-Store ownership for `STORE_SCOPED`, and matching Store/Product vertical for `SHARED`.
- Keep Store-local draft creation and edit recovery on their existing writer. A shared Variant selection creates an Offer under a current Store grant and never changes the shared Product or Variant. The Operator shared registry and proposal decisions require the current catalog authority. Existing owner receipts and offer identities must survive any separately authorized rebinding.
- Derive Customer eligibility live in one DSH database projection. Public readers apply channel and directory rules, and estimates and carts apply the requested quantity. A saved cart keeps an unavailable item for recovery. Merchant inventory applies the shared Offer readiness without requiring public Store visibility.
- Prove two same-vertical Stores can independently price and stock the same shared Variant. Reject mismatched Product/Variant, cross-Store private Product use, a different vertical and shared identity writes through a Store draft editor. Verify the fresh baseline, native price and stock readback, public visibility, private Store isolation, original receipts and compatible consumer output before admitting the scoped workflow.
