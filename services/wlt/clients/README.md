# WLT client — serving reads and isolated agreement commands

The [WLT OpenAPI entrypoint](../contracts/openapi/wlt.openapi.yaml) owns the
HTTP operations and financial response schemas. Consumers import the public
TypeScript API from `@bthwani/wlt` (`index.ts`). WLT alone selects and writes
financial facts: this SDK does not write funds, authorize checkout, activate
agreements or settle payments.

## Client modules

| Module | Responsibility |
| --- | --- |
| `wallet-read.ts` | Customer/Captain direct Native and Web reads, one operation-bound path, actor and response admission |
| `wallet-balance.ts` | Current Customer posted and available exact-YER balance; current Captain posted personal funding, not COD coverage, earnings or payout |
| `funding-history.ts` | Current Customer and Captain funding history, reversals and bounded UTC keyset cursor (at most ten entries per page) |
| `order-payment-readback.ts` | Actor- and checkout-bound allocation/release or explicit absence |
| `commercial-agreement.ts` | Operator and owned Merchant Store agreement proposal/review readback |
| `agreement-terms.ts` | Shared exact fee, collector, fulfillment and effective-instant domain for review and proposal commands |
| `errors.ts` | Bounded owner errors; wallet and funding DTOs reside with their respective parsers |
| `financial-domain.ts` | Exact financial identifiers, YER and PostgreSQL instants |
| `funding-cursor.ts` | Canonical funding keyset cursor encoding and admission |
| `native-connection.ts` | WLT-specific native host/port admission using the shared HTTP parser and Identity-owned Android connection topology |
| `agreement-command-input.ts` | Detached exact agreement proposal and decision inputs, including pre-recovery drafts |
| `agreement-recovery.ts` | Exact detached fingerprint generation, historical operation identity and durable claim readback |
| `isolated-agreement-command.ts` | Isolated agreement exchange and verified receipt settlement with explicit uncertain outcomes |
| `request-admission.ts` | One generated-operation-based route, role, native/browser connection and cursor admission boundary |
| `browser-financial-access.ts` | One browser grant, dispatch and same-family settlement lifetime across all four roles |
| `transport.ts` | Contract-bound read and command exchange, verified response framing, shared budget and cancellation |
| `generated/wlt-operations.ts` | Contract-derived method/path metadata; never edit manually |

## Admission and financial meaning

Native transport admits configured isolated HTTP origins on `127.0.0.1`
or `10.0.2.2` with an explicit valid port. Browser transport admits the exact
role-specific isolated application origin and WLT origin `wlt.bthwani.localhost`.
The shared financial boundary admits one detached receipt through Identity's
canonical browser-session parser before selecting the role and actor or
issuing any operation-scoped grant. Both read and write consumers retain that
same immutable family; no native bearer enters browser code. Reads and commands share one 12-second browser
lifetime across grant issuance, owner exchange and observe-only Identity
settlement. A renewal-required or replaced session never confirms an owner
result. A lost dispatched command remains unconfirmed. The transport sends
the native bearer or scoped browser grant without cookies, rejects redirects
and requires HTTP 200, JSON and
`Cache-Control: no-store` for successful reads. The direct owner sends
uncompressed JSON: contradictory length/transfer metadata and unsupported
encodings are rejected. A declared positive byte length must equal the
received UTF-8 representation. Streaming bodies are capped at 8,192 bytes
for funding history and 4,096 bytes for other reads; the same limits apply
when no length is declared. Cancellation or the single end-to-end budget
terminates the read, and the acquired reader owns cancellation and release.

One original byte-stream boundary admits Web, Node and Expo Native Fetch
responses. JSON must use an unambiguous application/json media type with
no charset or an explicit UTF-8 charset. A text-only bridge is rejected:
decoded text cannot establish the original bytes or a bounded read. A
fatal UTF-8 decoder and raw BOM rejection preserve the original wire
evidence. Native runtime compatibility and authenticated Android behavior
require actual device proof, not a simulated bridge.
The existing shared HTTP JSON parser rejects duplicate object names, unpaired
Unicode surrogates and wire numbers that would round to unsafe or different
integers. WLT separately rejects every nonintegral JSON number. Equivalent
integral decimal and exponent representations remain admissible; field-specific
bounds and schema validation still apply.
Parsers validate scope, response shape and exact whole-YER decimal amounts. Funding history uses exact UTC PostgreSQL microsecond instants (years 0001–9999, excluding the zero instant) for timestamps and cursors; no rounding or change to valid owner-issued cursors.
An empty standalone cursor response may be valid. An empty continuation of an accumulated page with `hasMore: true` contradicts the owner's immutable journal lookahead; merging rejects it and preserves the caller's confirmed prefix and retry cursor.
An absent allocation is not permission to replay an uncertain write.

Native financial reads and admitted Merchant consent require an explicitly configured Android development
build before session access. The approved [ADB reverse transport](../../../infra/README.md#connected-android-development-device)
admits only `http://127.0.0.1:3211` (Identity) and `http://127.0.0.1:3213`
(WLT). The emulator host alias still requires positive emulator evidence
(`isDevice === false`) and distinct configured ports on `10.0.2.2`.
Merchant agreement reads and consent use the same verified owner address on both the connected Android device and emulator. WLT still independently authorizes the operation and Store.
Release builds, iOS, mismatched owners and invalid or absent configuration
are not admitted. Web and admitted native consumers preserve current Identity
binding before and after the read; the owner independently verifies actor/role
and required DSH Store relation. Native cash-in remains unavailable.
The connectivity guard does not establish owner identity or replace actual
device/ADB mapping, HTTP, authorization and durable owner proof.

## Contract maintenance

From the repository root, regenerate only after an authorized contract change:
`node tools/dev/generate-openapi-operations.mjs wlt`.

Verify generated metadata without changing files using
`node tools/dev/generate-openapi-operations.mjs --check wlt` and
`pnpm check:contracts`.

The isolated Finance SDK entrypoints accept only a configured HTTP `127.0.0.1` origin. Merchant consent also accepts the configured Android emulator host-loopback origin `10.0.2.2`, subject to the native consumer admission above.
`recordIsolatedFinanceAgreementProposal` sends the expected current version,
operation ID and fee terms. Subscription amounts use whole-YER decimal text.
`recordIsolatedMerchantAgreementDecision` and
`recordIsolatedFinanceAgreementDecision` send the Store, exact proposal version
and operation ID, decision operation ID and role-specific decision. These
routes are mounted by the canonical isolated read/write runtime.

The caller supplies and retains one operation ID and immutable payload.
A verified receipt binds the Store, version and operation. Decision receipts
also bind the proposal operation. Receipts return `RECORDED` or `REPLAYED`.
`WltProposalError` and `WltDecisionError` distinguish
`NOT_SENT` (local admission), `REJECTED` (the current request's verified owner
rejection) and `UNCONFIRMED` (including lost, malformed or mismatched replies).
All protected financial reads and agreement commands require the exact owner 401 challenge
`WWW-Authenticate: Bearer realm="wlt"` in addition to private JSON and the
matching error code. Missing, duplicated or foreign challenges are invalid
owner evidence, not confirmed session rejection. A subsequent rejection
does not resolve a previous unknown effect. The SDK
never retries automatically, generates a replacement identity or implies
activation. Reconcile uncertainty with the original owner using the same
identity and payload. Actual authorization remains exclusively in WLT and
its Identity/DSH dependencies.

Contract parity and transport tests do not prove live authorization,
persistence or journey acceptance; use the existing
[Go owner and disposable PostgreSQL suite](../backend/README.md)
for those claims.
