# BThwani — Financial ownership, collection and Store agreements

ARTIFACT_CLASS: DOMAIN_GOVERNANCE_DRAFT
SEMANTIC_OWNER: governance/finance.md
POLICY_DECISION: HUMAN_APPROVED_2026-11-13; COLLECTION_RELATION_DEFAULTS_SUPERSEDED_2026-11-26; PAYMENT_ATTRIBUTION_AND_PROVIDER_DESTINATIONS_APPROVED_2026-12-01
IMPLEMENTATION_STATE_AUTHORITY: NONE

Approved target policy is not an activated provider, live payment, migration or deployed implementation. The 2026-11-26 decision supersedes earlier relation-specific collector defaults for future agreements, not binding historical rights. Protected activation requires actual owner contracts, legal consent, authorization and [safety](safety.md) risk proof.

## Financial integrity and distinct dimensions

Identity owns actor/access; DSH owns Store, relation/channel, commercial quote, Order and fulfillment; WLT exclusively owns internal money, funding, allocation/holds, ledger, agreements, fee attribution, receivables and settlement. Authoritative amounts are server-derived from trusted owner facts and versioned policy. Client totals, screenshots, provider labels, direct SQL, shadow Store ledger and alternate wallet/billing engines are not financial truth.

For every monetary movement, WLT records why the amount is due or moved, who actually receives or holds it, who is entitled to it, and which trusted evidence reference proves the movement. External payment methods and receiving identifiers follow the Finance-approved provider's contract for the specific operation. A provider's receiving identifier routes funds externally. WLT uses its own stable operation identity to match evidence to the correct payment, funding intent or settlement before posting once. Keep financial evidence admission and the invariant checks under one WLT authority across providers and operations; authenticate evidence and verify the applicable approved contract, actor/purpose, amount, currency, reference, destination, fees and state before any authorized monetary effect. Provider-specific transport and evidence formats do not grant financial authority. Require Cache-Control: no-store on owned sensitive financial evidence responses and the synthetic simulator contract; it controls caching, not authenticity or successful payment. Apply external provider cache/evidence rules according to its approved contract; unconfirmed or contradictory evidence cannot authorize a posting. See [environment boundaries](engineering.md#external-financial-rails-by-environment).

YER amounts are exact integers; amount_minor = one YER. No authoritative binary floating-point arithmetic. WLT applies versioned rounding to amount × rate_bps / 10,000. Every monetary effect must balance, be authorized, attributable, immutable in history, correlated, concurrency-safe, idempotent and canonically readable. DSH proves the qualifying transition; durable handoff and WLT posting are separate, not a distributed atomic transaction. Reconcile unknown/partial outcomes using the same logical identity and payload before another effect.

Four independent dimensions:
- Store relation and Order sales channel are separate DSH facts under [stores](stores.md) and [commerce](commerce.md).
- WLT fee model COMMISSION or SUBSCRIPTION is separately accepted and Finance-approved for either relation.
- WLT collector PLATFORM_MANAGED or STORE_MANAGED is separately accepted for either relation; never infer it from relation or fee model. Older PLATFORM_COLLECTION/MERCHANT_COLLECTION are historical meanings, not alternative live enums.
- DSH fulfillment method is independently eligible subject to current financial, operational and legal readiness.

CustomerPaymentAllocation answers how the customer's payable amount is funded (admitted wallet/cash); SettlementAllocation answers how entitlement/funding is distributed (Store proceeds, commission, Captain earnings, discounts, subsidies, refunds and adjustments). Platform-funded discount is a funding source, not another copy of merchandise value.

## STORE_COMMERCIAL_AGREEMENT — Accepted effective fees per Store
CAPABILITY_ID: STORE_COMMERCIAL_AGREEMENT

WLT owns agreement identity, version, terms, proposal and provenance, owner consent/decline, Finance review, activation, supersession and audit. DSH supplies verified Store and eligible fulfillment context. Registration may propose effective owner-backed defaults but cannot accept, bill or activate automatically. Agreement terms are Store-specific, never inherited as actual charges from another Store or merely a Store Type. No second billing engine or agreement writer.

### Terms and admission

COMMISSION uses qualified product value for admitted percentage commission, exact accepted basis points and rounding, with agreement/version, mode and basis frozen at Order confirmation. Post deduction or platform receivable once. The historical fixed-YER commission alternative is not authorized by a percentage-only field; it remains unavailable without explicit compatible WLT terms, owner contract, accounting treatment and proof. SUBSCRIPTION specifies recurring exact YER plan amount, billing period and timezone, service scope, implemented capacity/entitlements, effective date, consent, due/grace, renewal/termination, adjustment/refund and reconciliation. WLT alone produces a uniquely identified invoice/charge per agreement version and period; unknown payment outcome cannot create a second invoice/debit. Expiry/nonpayment cannot silently revoke Identity access, ownership or previously entitled records/drafts. Any operational restriction requires separate admitted policy.

Only one effective COMMISSION or SUBSCRIPTION model per Store at a time; no HYBRID. Each may apply to either relation and eligible collector. Neither fee model implies cash custody, Store publication, dispatch, checkout or a payment rail. Explicit zero commission is a Store-specific term, not subscription, automatic discount expiry or consent waiver. Trial, free/grace and later paid terms require effective version and consent. Store Type suggestions and configurable plans are prospective; actual accepted agreement alone authorizes applicable charges. No invented example prices or fee values.

### Consent, review, activation and version change

Proposal binds exact Store, collector, model, modes, terms, reason, actor, provenance, version and operation identity. Bound Merchant owner alone accepts the exact version; role admission, Store creation, silence, catalogue readiness and publication are not acceptance. Finance authority and distinct recorded consent are required for review. Current executable owner contract and isolated decision tests deny proposer self-approval. The donor's historical initial-Operator self-approval exception must not be reinstated through policy wording or Root Owner status; any material conflict requires an explicit authorized semantic decision and protected risk proof. No actor may approve for the Store owner.

Separate proposed, Merchant-accepted/declined, Finance-reviewed, effective active and superseded meanings. Finance review is not activation: isolated proposal/decision commands do not create an effective agreement, authorize checkout, allocate money or write the ledger. Activation requires actual implemented and accepted quote/invoice, payment, posting, reconciliation, settlement, permission and legal/financial proofs. In particular, Direct commission, subscription and platform-collected Direct Orders must not be inferred available from their target admission or isolated review result.

Exactly one active version; every durably enabled fulfillment mode requires explicit compatible pricing/commission terms, including explicit zero product commission for admitted subscription modes, not omission. A change to terms/model/collector, added mode or material change/removal of mode terms requires a new version with consent and safe effective cutover before new obligations. Temporary pause/resume of a durably admitted mode is DSH operational state, not an agreement rewrite. Operational toggle cannot add a mode outside the effective agreement. Preserve Store identity, links, prior Orders, accepted terms, open disputes, cash obligations and periods during change. Missing context, invalid rates/modes, wrong scope, missing acceptance or approval, stale/conflicting version and unsupported activation fail closed; read actual WLT/DSH results before retry.

## ORDER_PAYMENT_COLLECTION — Customer funding, cash custody and collector obligation
CAPABILITY_ID: ORDER_PAYMENT_COLLECTION

WLT owns exact payment intent/allocation, reservation, collection state, COD exposure/receivable, Store commission receivable, adjustment financial deltas, refund and settlement from authoritative DSH snapshot and qualifying transitions. Freeze responsible collector for merchandise and delivery value and actual custodian where different. Customer sees available payment methods, collector and recourse before confirmation. Payment method/source is independent of fulfillment mode.

| Collector | Admitted meaning |
| --- | --- |
| PLATFORM_MANAGED | Platform controls supported prepaid WALLET, COD or MIXED rails, WLT liabilities, refunds, holds and beneficiary settlement. Physical custody follows accepted Captain/Store terms. |
| STORE_MANAGED | Store or its explicitly affiliated Captain receives actual external sale proceeds outside platform custody. DSH records collection/handoff; WLT accounts only for verified platform-owned fees and obligations. Initially only specifically admitted Store-collected flow, e.g. cash at eligible pickup/Store delivery. |

Either collector may apply to either relation/admitted channel only when accepted agreement and actual checkout, Identity, fulfillment, custody, settlement and legal/security evidence permit. Store-collected cash is not a Customer Wallet credit, platform cash or platform Captain liability; unsupported combinations fail closed, never silently remapped. An external provider balance is not an internal checkout source.

### Captain physical COD and exposure

In the approved initial BThwani Captain model the independent Captain keeps physical Customer cash. BThwani does not accept new physical remittance from Captains or Merchants, or assume physical disbursement to them. A Captain's exchanger deposit is external wallet balance until verified Cash-In. Store-affiliated Captains and Store-collected cash are not platform Captain custody.

At exact atomic assignment/acceptance of a positive COD/mixed cash portion, available unheld coverage = posted Captain WLT balance minus active COD holds, payout holds and other governed locks. Approved initial eligibility requires this cover strictly greater than complete confirmed Order payable (products and delivery), not merely cash portion. Atomically reserve 100% of actual positive cash portion; concurrent reservations cannot reuse cover. Prepaid-only Orders have no COD coverage requirement; prepaid Customer Wallet portion is never debited from Captain again. On confirmed collection/delivery by the assigned Captain, WLT posts applicable delivery entitlement and debits reserved cash against receivable once (DEBITED). No subsequent same-cash remittance. Cancellation before collection releases hold without debit. Goods loss needs separately bounded contractual controls; cash hold alone is not loss compensation.

Historical initial activation funding reference is 10,000 YER, checked only before first availability, not midnight reset or mandatory daily top-up. Previously activated Captain may take prepaid Orders subject to identity, standing and goods-custody risk. Validate quantitative adequacy and concurrency before activation; changes to threshold require explicit future-effective WLT policy and evidence, preserving frozen Orders. Historical FINALIZED/REMITTED are actual old states, not automatically DEBITED or subject to second charge.

### Store-collected proceeds and commission receivable

For eligible CUSTOMER_PICKUP paid in cash, Store receives and retains proceeds. For PARTNER_CAPTAIN cash, affiliated Captain transfers collected proceeds to Store and DSH records collection, handoff and acknowledgment; WLT creates no platform Captain COD receivable, wallet movement or earning from those proceeds. Store Captain wages remain Store responsibility.

Under accepted COMMISSION WLT records platform receivable from exact Store, Order and actual collection evidence. Store-retained proceeds are not credited a second time as Merchant wallet earnings. Outstanding eligible commission receivables reduce only the same liable Merchant's lawfully eligible earnings before payout under accepted Store-specific attribution and authorized offset; never another Merchant's entitlement or unapproved cross-Store offset. WLT clears by verified receipt/remittance, lawful offset, reversal or period settlement; verify payer, destination, amount, balance, statement/counterparty and exact source. Merchant report, uploaded image, closed case or ambiguous provider result does not prove settlement. Duplicate reference, mismatch, overpayment, stale account, timeout and refund-after-payment stay reconcilable. Period/due policy cannot rewrite accepted terms. See PARTNER_COMMISSION_REMITTANCE in [journeys](journeys.md).

### Delivery tariff, markup and promotions

For eligible Store-affiliated delivery, Store chooses admitted free, fixed or distance-based delivery fee under versioned terms; economic owner and collection responsibility are frozen per Order. No platform Captain wage, exposure or margin inferred. Pickup has no platform Captain fee/custody.

The donor-approved initial BTHWANI_CAPTAIN combination permits a fixed Customer delivery markup on standard distance tariff only for an eligible zero-product-commission Store with exact accepted WLT terms. Customer sees full fee before confirmation. WLT freezes base tariff, markup and agreement; reject mismatched markup or application to another mode. Captain earns entire base distance tariff; distinct markup is platform delivery-margin income (historical PLATFORM_DELIVERY_MARGIN_INCOME), not reduced Captain entitlement or disguised product commission. Nonzero commission plus markup or another stacking combination requires separate approved economics/conservation and actual owner proof. WLT accounts for exact frozen promotion funding split without duplicate charge or reinterpretation.

### Refunds and compensation

DSH owns lawful cancellation/adjustment under [commerce](commerce.md), including frozen Store-Type rule, actual stage, consent and permitted actor. Technical checkout rollback is not commercial cancellation. WLT releases original reservation/cash obligation before collection, not new credit. A qualifying accepted OrderAdjustment records one durable WLT reconciliation case; cancelled payment intent cannot create a new case. Before collection a pending case is not authority to reprice, collect more, refund, credit or proceed through incompatible fulfillment. Block incompatible transition until authorized WLT repricing/cancellation readback. After collection a new balanced delta or reversal preserves the original snapshot; prove collected payment, approved amount, funding source, remaining entitlement and affected Store/commission allocation. Additional value requires lawful WLT authorization, never assumed by Merchant/DSH.

Verified eligible Customer credit returns to the existing WLT Customer Wallet by default, spendable at eligible Stores, not a separate refund writer or promise of money. No automatic compensation, guessed credit, duplicate reimbursement or silent reduction of Store earnings. Exceptional external return follows authorized manual Operations/Finance transfer, receipt and independent reconciliation; no platform physical cash handover or duplicate credit. Any actual Store-custody cash return must follow its accepted legal collector obligation and reconcile, not revive platform cash routes.

Narrow admitted platform-funded compensation: confirmed-collected, Customer-approved full-item removal on an already completed Order with no promotion/discount. DSH derives amount from immutable line; authorized Finance reviews, WLT checks collected evidence and caps total credits to original line amount. Post audited platform expense versus Customer Wallet liability once per adjustment; DSH closes only after actual WLT ledger and wallet readback. Not reversal of settled Merchant proceeds. An APPLIED removal cannot yield second compensation for that line. Other quantity, Store-funded, promotional, pre-collection or disputed cases remain open until correct reconciliation. Deny adjustment/cancellation/collection races, insufficient amount and duplicate case/effect; unknown collection remains unknown.

## CUSTOMER_BALANCE_FUNDING — Verified external-to-internal credit
CAPABILITY_ID: CUSTOMER_BALANCE_FUNDING

WLT owns FundingIntent, exact amount/currency, one stable logical identity, purpose-to-wallet resolution, provider event application, fee and internal credit. External official-wallet rail supplies authenticated evidence/query/transport only; it never chooses ledger destination. Only verified Customer and BThwani platform Captain funding purposes admitted, not Merchant/Store/Store-affiliated Captain Cash-In. Confirm successful evidence under approved provider contract, actor/purpose, currency, amount and reference; timeout, duplicate/replayed callback, reversal, delayed or mismatched evidence remains unresolved until owner/provider reconciliation. Do not invoke another rail while duplicate movement remains possible. No provider credentials or secrets enter client authority. Customer sees own actual posted funds/transactions.

Under approved provider terms where BThwani bears Cash-In charges, credit verified beneficiary gross, debit actual net external settlement and separate platform fee expense in one balanced atomic idempotent event. Actual nonnegative fee is frozen from authenticated trustworthy provider evidence; zero fee needs no expense entry. No hardcoded 2%, guessed fee, undisclosed gross deduction, non-success fee posting or changed fee under the same operation identity. EXTERNAL_SETTLEMENT_CASH and PLATFORM_CASH_IN_PROVIDER_FEE_EXPENSE are historical economic labels, not mandatory table names. Future fee changes depend on actual provider agreement and safe prospective policy. Isolated simulator evidence alone does not prove accounting; prove internal effects through actual WLT and isolated PostgreSQL; follow [engineering](engineering.md#external-financial-rails-by-environment) for activation.

## CAPTAIN_BALANCE_FUNDING — Initial funding and subsequent internal credit
CAPABILITY_ID: CAPTAIN_BALANCE_FUNDING

Apply verified Cash-In law above only to an active BThwani Captain financial relationship and separately authorized server purpose. One internal Captain balance, not distinct top-up/COD wallets. Distinguish personal funding from earned entitlement, COD liability, gross exposure, payout holds and goods custody. Personal funding can replenish verified coverage but is not delivery earnings or physical remittance to BThwani and is not eligible for earnings withdrawal. WLT derives eligible earnings from actual earned entitlement and its prior settlement/adjustment history, capped by real posted unheld balance; a Cash-In must never increase the earned entitlement or allow already settled earnings to be withdrawn again. Any return of personal funding requires a separately admitted financial operation, not an earnings payout. No automatic daily top-up, fabricated funding, negative hidden balance or Store-affiliation entitlement. Provider reversal, unknown or repeated event needs the same owner reconciliation and readback.

## PARTNER_CAPTAIN_EARNINGS_SETTLEMENT — Beneficiary and external payout
CAPABILITY_ID: PARTNER_CAPTAIN_EARNINGS_SETTLEMENT

WLT owns earnings from explicit qualifying canonical events once, per-Store/Captain attribution, eligible amount/holds, recipient assignment, official destination, payout, external evidence and reconciliation. Preserve historic binding entitlements without re-attribution or new retired rewards. Finance workspace may distinguish beneficiaries while reusing identical canonical settlement controls.

### Authority, recipient and destination

Financial access is operation-specific under the [direct WLT owner-access rule](architecture.md#cross-owner-consistency-and-boundaries). Identity establishes current role, session and permissions; WLT independently authorizes the requested financial effect against the applicable resource, action and verified owner facts. Missing, stale, foreign or invalid authority fails closed. An Operator acting in the Finance workspace requires the current explicit Identity `finance` permission under [Identity](identity.md#finite-operator-workspace-permissions-and-session-hardening), plus actual action and Store authority where applicable, including agreement proposals and Store Type financial suggestions. The Operator role or Finance workspace access alone cannot authorize financial execution. Customer, Merchant and Captain use their own role-specific admitted WLT contracts and scopes, not an Operator Finance permission or an alternate financial writer. Customer and Captain may access only their authorized actor-bound financial facts and operations; Merchant aggregates only owned Stores, and delegated accountants only currently granted Store scopes. Preserve exact Store-level attribution. Read/report, intake/request, recipient routing, approval, execution and reconciliation remain separate powers; none implies another. Actual contract and runtime admission, including presently unimplemented or isolated-only commands, must be proved before use; this target law grants no new role, permission, command or production effect.

Only actual eligible Store owner may change/reconfirm one effective recipient actor per Store through versioned, effective-time, audited WLT relation. DEFAULT_OWNER applies to future unpinned eligible intents; SELECTED_VERIFIED_STAFF requires explicit eligible verified actor with current Store relationship and Finance-approved destination/provider. RECIPIENT_REVIEW_REQUIRED fail-closes from broken eligibility, Identity, membership or destination; future readiness remains blocked until legal owner selection/reconfirmation and required verification. No silent fallback or continued payment to revoked staff. Other assignment transitions are owner-initiated. Payout request cannot change recipient. Bulk selection creates distinct per-Store assignments, and different beneficiaries/destinations require separate transfers. No staff grant or Finance authority substitutes for actual owner routing decision.

An external receiving destination is a separate WLT fact. Finance verifies the approved provider, the provider-recognized receiving identifier and its type for the transfer, and the destination's link to the beneficiary's current verified Identity and official name. Use the verified Identity phone as the receiving identifier only when the provider accepts it for that beneficiary and transfer. Beneficiaries may indicate provider preference and view the verified destination read-only. Finance controls verification and destination changes. Changes to relevant Identity facts, including a phone used to verify or route the destination, or to the recipient, relationship or destination make unexecuted instructions stale until reverified. Preserve historical destinations and pinned payout snapshots. Reconcile an executed transfer using actual evidence.

### Intake, payout and reconciliation

One open settlement intake per eligible Merchant or BThwani Captain, positive WLT-verified eligible funds only. Freeze server-resolved amount and exact authorized Store allocation with stable identity; duplicate/concurrent/replayed intake returns same. Intake without verified destination is Finance review request only, not hold, ledger posting, payout or implied disbursement. Only separate canonical payout path after current Identity, actual eligible amount, Store routing, verified active destination and specific Finance authority may reserve funds; link intake after owner readback. Missing/unknown facts leave actionable pending/held state.

WLT creates unique payout/hold and pins approved beneficiary, destination, amount, Store allocations and relevant versions. Admitted external execution is manual official-wallet transfer, not assumed provider payout API. Before approval/execution and especially not-yet-executed instruction release revalidate current Identity and official name, assignment, the verified destination and the facts used to verify it, actual Finance scope, hold/version and conflicting release/settlement. Missing, stale or review-required result blocks; no silent substitution. Preserve approved/executing/transferred/reconciled historical snapshots.

Each transfer requires its own receipt/evidence and matched official statement row; statement retained once per period/batch. XLSX is immutable execution artifact, not accounting writer. Independently authorized reconciliation verifies amount, currency, beneficiary/destination, reference and matching statement before WLT finalizes once; execution proof alone is not completion, and executor cannot reconcile own transfer merely from Finance access. Insufficient eligible funds, destination refusal, duplicate payout/statement, missing receipt, unknown execution, mismatched statement, provider failure or conflicting review remain explicit on original identity until reconciled. Never start fresh transfer from ambiguity.

## CUSTOMER_BALANCE_MANUAL_WITHDRAWAL — Exception-only withdrawal
CAPABILITY_ID: CUSTOMER_BALANCE_MANUAL_WITHDRAWAL

Not Customer self-service, Order refund, funding, earnings or COD remittance. Authorized Operations records exceptional request, Customer identity, reason and supporting authorization/evidence; intake does not grant Finance authority. WLT derives actual eligible internal balance and holds approved amount. Separate authorized Finance approval, manual external transfer to a destination verified under the [same receiving rules](#authority-recipient-and-destination), per-transfer receipt and different authorized operator reconciliation with statement row precede reduction/finalization of Customer liability. Unknown, duplicate, mismatch, unsupported or unconfirmed effect remains held/open; retry preserves original identity. No generic payout button or operator arithmetic as money truth.

## Financial policy values and protected history

WLT owns supported bounded commissions, subscription amount/period, settlement interval, min/max transfer, delivery distribution, initial activation, COD cover, refund/compensation ceiling and collector independent of relation. Apply [architecture](architecture.md#safe-change-protocol), exact accepted agreement compatibility, effective version and attributable readback. Supported changes require no code deployment, new semantics require actual approval/implementation. Never configure away conservation, exact currency, once-only posting, consent, verified beneficiary or protected rights. Preserve accepted earlier Orders, periods, holds and settlements.

Legacy physical remittance and enrollment/referral rewards are not new writers. Retain actual old counterparty, cash/provider custody, legal evidence, identifiers, immutable ledger, old destinations, settled periods and genuinely unpaid binding liabilities. Only authorized WLT reconciliation and lawful settlement/documented disposition resolve outstanding records; no new eligibility from historical enrollment or Store publication. Unknown legacy evidence is RECONCILIATION_REQUIRED; protected schema mapping remains unaccepted until donor/current records and recovery proof are established. Do not invent fees, subscription prices, tax or legal terms.

## Order economics and financial measurement

WLT owns monetary attribution; DSH owns qualifying Order/line/quantity/fulfillment/snapshot evidence. Report merchandise value, platform-earned revenue, Store/Captain entitlements, custody, Customer funding, fees, promotion and settlement separately. Cash received, wallet funding, gross merchandise and payable to others are not automatically platform revenue. Use accepted frozen economics, exact integer YER and approved accounting treatment.

Contribution margin = qualifying platform-earned revenue less attributable variable costs borne by platform (applicable Captain expense, provider fee, platform-funded discount and other documented variable costs). Count adjustment/refund once; no already-netted cost twice, Merchant-funded discount as platform expense or invented Merchant COGS. Separate estimate, committed effect, settled result and unknown/unallocated cost; period and reconciliation completeness explicit. Margin is not net profit. No proxy/analytics ledger proves balances or earnings. Reuse WLT conservation/reconciliation tests and verify metric attribution, units and duplicate/reversal handling.

## Canonical financial ownership and allocation boundaries

*Target WLT ownership contract — not proof of live financial activation or provider readiness.*

```mermaid
flowchart TD
  subgraph Inputs["Authoritative Upstream Facts"]
    ID["Identity\nVerified Actor & Finance Authority"]
    DSH["DSH\nImmutable Order Snapshot & Qualifying Transitions"]
    AG["WLT Commercial Agreement\nVersioned, Consented & Finance-Approved"]
  end

  subgraph WLT_Core["WLT — Sole Financial Ledger Owner (Exact Integer YER)"]
    ALLOC["CustomerPaymentAllocation\nWALLET / COD / MIXED"]
    LEDGER["Immutable Balanced Ledger\nOnce-Only Idempotent Posting"]
    COD["Captain COD Coverage & Exposure\nCash-Only Hold / Release"]
    SETTLE["SettlementAllocation\nProceeds, Commission, Earnings, Refunds"]
  end

  subgraph Collectors["Collector Boundaries"]
    PM["PLATFORM_MANAGED\nWLT Liabilities, Holds & Payouts"]
    SM["STORE_MANAGED\nExternal Proceeds; WLT Tracks Platform Fees Only"]
  end

  subgraph Payout["Evidence-Backed Payout & Reconciliation"]
    DEST["Verified Beneficiary & External Destination"]
    XFER["Manual Official-Wallet Transfer + Per-Transfer Receipt"]
    RECON["Independent Statement Reconciliation\n(Distinct Operator)"]
  end

  ID & DSH & AG --> ALLOC
  ALLOC --> PM & SM
  PM --> LEDGER
  SM --> LEDGER
  ALLOC -. "BTHWANI_CAPTAIN cash > 0" .-> COD
  COD --> LEDGER
  LEDGER --> SETTLE
  SETTLE --> DEST --> XFER --> RECON
  RECON -. "Finalize Once" .-> LEDGER
```

## Acceptance before financial activation

Prove all applicable permitted relation/channel × model × collector/fulfillment/payment combinations, including denied DIRECT marketplace and unsupported activation. Verify explicit versioned terms, distinct proposal/consent/review/activation and denied self-approval, exact price/commission/markup, consent, COD/WALLET/MIXED, atomic gross eligibility and cash-only holds, concurrency, unknown/replay, pre/post-collection adjustment and cancellation, disputes/refund, commission offsets, provider-approved phone and non-phone receiving identifiers where supported, rejection of unsupported or unverified destinations, destination and recipient changes, transfer/statement reconciliation, exact ledger conservation, personal funding excluded from earnings withdrawal even after replenishment or replay, no duplicated debit/fee/invoice, historical obligations and negative access. Use actual WLT/DSH/Identity runtime and durable readback plus protected restoration, internal risk, legal/contract and consent evidence where applicable. Apply [safety](safety.md#proof-internal-technical-risk-assurance-and-incident-readiness); no extra outside reviewer merely to choose approved target policy, but actual operational segregation of duties remains mandatory. Mock, HTTP 200, syntactic pass and source documentation do not prove financial activation. Unexecuted proof remains NOT_RUN/REVIEW_BLOCKED at the actual owner.
