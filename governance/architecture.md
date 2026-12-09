# BThwani — Ownership, Policy-Driven Operations and Integration Law

ARTIFACT_CLASS: DOMAIN_GOVERNANCE_DRAFT
SEMANTIC_OWNER: governance/architecture.md
IMPLEMENTATION_STATE_AUTHORITY: NONE

## One author, one engine, one effective truth

For every distinct business, technical or engineering responsibility, current or future, establish one accountable semantic owner and one canonical logical implementation. Each fact has one authoritative source and readback; each mutable fact has one authorized logical write authority; each rule or decision has one canonical definition and authoritative execution; each contract has one executable provenance; each effective configuration has one owner-defined resolution contract. A second independently maintained implementation, rule, writer, source, contract or configuration performing the same responsibility is prohibited, including inside the same service or database. A different actor, channel, platform, layer or implementation language does not establish distinct necessity.

Logical unity is not a physical singleton or a demand for a universal engine. Cohesive internal modules, multiple authorized commands through the same owner, equivalent runtime replicas, generated contracts, bounded read projections, caches, historical snapshots and necessary independent enforcement at trust/persistence boundaries may coexist without competing authority. They must preserve owner semantics, provenance, authorization, consistency and failure/recovery behavior; derived or stale state cannot authorize a new effect. Different facts, contexts and independently necessary constraints must remain distinct. Follow [engineering refoundation and acceptance](engineering.md#mandatory-removal-and-clean-refoundation) to discover, eliminate and prove absence of competing responsibilities in the affected scope.

**Human-approved 2026-12-06 — ZERO BFF — ZERO INTERMEDIARIES — ZERO PARALLEL ENGINES — DIRECT CANONICAL ACCESS — NATIVE FIRST.** The prohibition is the default across every business, technical and engineering responsibility, including source, functions, packages, API/SDK, configuration, tools, tests, operations and governance. Consume the actual canonical implementation through its original admitted public or local interface; no added application or internal layer whose function is forwarding, redirecting, wrapping, re-exporting, aliasing, translating equivalent contracts or recreating an existing responsibility. The name, location, size, convenience, number of consumers or claimed security/compatibility benefit of a layer cannot establish an exception. If the owner's interface or behavior is deficient, refound that owner; place a genuinely distinct required responsibility at its canonical owner, not in a replacement relay. No central intermediary replacing several intermediaries, renamed path, fallback or executor-granted exemption.

Native framework entrypoints, the owner's explicit public package export and contract-derived client, cohesive internal implementation, actual independent authorization/persistence enforcement, and existing specifically authorized native transport/TLS boundaries are constituent responsibilities, not alternative application APIs or exceptions to zero intermediaries. They may not be used to introduce forwarding-only source, transfer business authority, relay credentials through another application or bypass the original owner. A new protected network boundary requires its actual specific authorization under [safety](safety.md#software-and-supply-chain-safeguards); no such authorization follows from this rule. Where direct consumption is not yet safe, keep the affected transition open, transfer necessary protection at its original owner, prove all affected consumers and remove the losing path. Do not admit a weaker operation. Physical placement and import/export rules belong to [repository structure](../REPOSITORY-STRUCTURE.md#placement-and-simplification-law); removal and evidence belong to [engineering](engineering.md#mandatory-removal-and-clean-refoundation).

| Owner | Exclusive facts and operations |
| --- | --- |
| Identity | Actor identifiers, admission, authentication, sessions, platform permissions and their revocation |
| DSH | Store relation, publication, availability, catalog, Offer, authoritative quote/price, cart, Order, serviceability, dispatch, fulfillment, operational policy and bounded employment |
| WLT | Accepted commercial agreements, fees, collector liabilities, wallet, immutable ledger, COD exposure, payouts and settlement |

DSH owns bounded HR; Identity owns credentials and platform authority; DSH Store grants determine Store scope; WLT alone records financial effects. Company and Merchant employment are isolated. No fourth service or parallel HR engine follows from this capability.

The single Operator Policies experience composes owner-backed controls. It never becomes an independent rule engine, settings database, price calculator or synchronization writer.

## Policy-driven architecture — authoritative distinction

An authorized recurring commercial or operational choice shall be owner-configurable without source deployment. This includes supported Store relations, fulfillment modes, delivery price, fees, collection and settlement choices. A configurability requirement is not authorization to invent a generic rule system.

Distinguish four facts:

1. Definition: bounded owner contract, permitted values and scope.
2. Effective policy: versioned decision, approved global default, then authorized relation/city/business scope, then explicit Store exception as applicable. An absent or invalid policy must not create an imagined fallback.
3. Accepted WLT Store agreement and DSH publication/eligibility: separate constraints that may be stricter than general policy.
4. Confirmed transaction snapshot: agreed price, payment allocation, relevant policy versions and obligations frozen for that transaction. Later policy edits never retroactively rewrite it.

Each owner implements its own typed semantics. The architecture does not prescribe a generic policy table, interpreter, duplicate settings store or per-domain configuration service. See [engineering admission](engineering.md#policy-implementation--changeable-parameter-discovery-and-validation-boundary).

## Safe change protocol

A policy mutation follows current Identity authentication and owner authorization → validation of scope, permitted values, operational/legal readiness, active agreements and expected version → atomic, attributed, reasoned and idempotent owner write with effective date and audit → durable owner readback → application by the next eligible operation.

Concurrent incompatible writes cannot both succeed. An uncertain response requires reconciliation by operation identity and owner readback before a retry that could create another effect. Rollback creates a new authorized version; prior accepted agreements, confirmed transactions and audit history remain intact. Startup and seed must never overwrite an effective accepted policy; an initial default is installed only through the authorized owner lifecycle.

Security, tenant isolation, consent, monetary conservation and retained rights are nonconfigurable invariants. Direct platform-Captain service, wallet, subscription or externally collected Direct payment may be enabled only after the actual complete owner flow is lawful, authorized and proven. UI selection or a policy row cannot establish readiness. Apply [safety](safety.md#policy-mutation-protections) for negative security evidence.

## Store model and transport

A Merchant may have several Stores; DSH owns MARKETPLACE/DIRECT relation, the single Order engine, eligibility, serviceability and fulfillment. WLT owns COMMISSION/SUBSCRIPTION terms, agreed collector and financial obligations. DSH fulfillment selection is constrained by Store, Captain, geography, checkout, finance and safety. Publication, listing, public Web presence, wallet and cash are distinct facts, not implied grants. See [Store](stores.md), [commerce](commerce.md), [fulfillment](fulfillment.md) and [finance](finance.md) for their exact domain semantics.

Technical adapters own transport and provider mechanics, not business facts. DSH owns media relationships, publication eligibility, Order conversation/message meaning, discovery-content semantics and transactional notification intent and recipient read state. Notification projections consume authorized committed canonical events, including verified WLT and Identity facts, and cannot create or alter the originating owner's entitlement, grant, payment or Order. DSH governs notification recipient scope, intent, deduplication and readback. Provider delivery/device receipt is transport evidence only; delivery failure cannot undo a committed message or other business effect. Use [journey proof](journeys.md) for applicable projection and recovery evidence; no separate notification service, shadow inbox or parallel writer follows from adding a provider. External financial providers remain rails around WLT truth, never internal ledger owners.

A distinct new persistence structure, service, engine, bus, mechanism or package requires demonstrated current responsibility not correctly expressible by its existing owner, evidence that reuse or extension is insufficient, and a unique fact, contract and writer within applicable authorized admission. Identity, DSH and WLT are the currently implemented business owner set, not a permanent service-count ceiling. Under the [standing development authorization](README.md#capability-admission--continuous-engineering-and-evidence-based-readiness), executors may independently admit and implement a new necessary service boundary when the above necessity and distinct ownership are demonstrated. Reconcile affected domain governance, placement, native workspace and runtime admission, contracts, consumers and verification with the new boundary as part of its complete implementation; no separate human approval for ordinary development, no duplicated existing owner, no bypass of protected runtime or production authority. A different channel, Store relation, actor surface, team, model or provider is not a distinct responsibility. This is a necessity rule for structural expansion, not an additional capability-voting process for work within admitted owners. Bounded projections and adapters may be rebuilt from owner truth; controlled migration coexistence must preserve readback and remove the losing path under [safety](safety.md).

## Cross-owner consistency and boundaries

- **Direct owner access; zero application BFF — human decision 2026-12-02.** Customer, Merchant, Captain and Control Panel are presentation clients of the original admitted owner APIs (currently Identity, DSH and WLT) through their public contracts/SDKs. **WLT is the authoritative financial read/write service for all four surfaces.** Each surface must support the financial reads and transactional commands required by its admitted capabilities, subject to the current actor's operation-specific authority and resource scope; the caller requests an effect, WLT alone authorizes and records it. No application or other service may write WLT persistence directly. Read-only admission is an interim capability boundary, not a permanent restriction on a surface or WLT. Follow [finance](finance.md) for business semantics and the [WLT development and runtime admission decision](engineering.md#local-development-data-lifecycle) for actual write admission; missing commands are implementation gaps, not authority to activate unaccepted operations. Application-host business/API forwarding, session-credential relays and replacement proxies/adapters performing those responsibilities are not target architecture. Identity owns session issuance, rotation and revocation; each receiving owner owns admission of direct requests and its operation-specific authorization, resource scope, validation and effect. Browser transport must preserve credential isolation and security at the actual owner trust boundary; native clients retain their direct owner contract. An existing BFF is transitional removal debt, not an architecture exemption. Do not introduce or expand it; preserve necessary protections until the complete affected consumer transition is proven under [safety](safety.md#software-and-supply-chain-safeguards), then delete the replaced route, source and references. Do not expose credentials, bypass security or use a renamed intermediary to satisfy the removal count. Presentation rendering and native network/TLS routing do not confer business authority or a new application API.
- Never use another owner's database as an integration interface. Each owner controls its durable persistence and migration history under [SQL-01](engineering.md#sql-01--safe-one-baseline-per-owner-fresh-bootstrap-protected-upgrades). A justified, bounded, explicitly owned read projection may consume authorized owner facts but never write them.
- Every owner validates the current actor, Store scope, agreement, availability, expected version and other applicable invariants at its actual operation. Authoritative checkout price/eligibility is revalidated; neither client preview nor historical read grants a future write.
- The semantic owner defines each shared contract value once: identity/type, exact representation, accepted domain, units/precision, absence/error meaning and permitted state transitions. Preserve identifiers and historical references verbatim; consumers cannot trim, normalize, reinterpret or widen them. Where a route or capability has a narrower admitted domain, specify it as that operation's constraint without redefining the underlying owner identity. Align actual OpenAPI, Go, SQL, generated clients and application readers/writers with the owner semantics; enforce independently at the relevant trust and persistence boundaries rather than introduce a universal validation engine.
- Use exact interoperable representations for identifiers, monetary values, counters and versions. For JSON integers consumed as JavaScript numbers, require the domain to be within the exact interoperable integer range; choose an explicit lossless representation if the owner needs a larger range. Specify byte versus Unicode scalar length and encoding rules; schema keywords are not substitutes for owner checks they cannot express. Reserve the necessary legal terminal, suspension or revocation transitions before exhausting a version/sequence, deny overflow or ambiguous input, and preserve recoverable history. A necessary representation/identity migration must be explicitly versioned, reviewed, compatible and preserve historical references and rights. Verify parity through [API-01 and owner acceptance](engineering.md#api-01--openapi-organization-and-semantic-equivalence-gate).
- Each owner contract has one executable provenance. Follow [API-01](engineering.md#api-01--openapi-organization-and-semantic-equivalence-gate) for generated parity and actual contract consumers. A shared package, generated client, UI host or alternate deployment cannot become a business writer or access authority.
- DDD, Clean/Hexagonal architecture and SOLID are design aids, not reasons to manufacture layers. Use the simplest native mechanism that fulfills the real contract and failure semantics. Refound cohesive responsibilities at their existing semantic owners; transfer consumers before removing redundancy. Physical placement remains solely with [repository structure](../REPOSITORY-STRUCTURE.md).

## Untrusted input and bounded handoff — retained source law

All input, including authenticated transport, caller-supplied actor/Store identifiers, external provider payloads and AI output, is untrusted for business authority. Admit the wire representation without losing or ambiguously interpreting contract values, then validate the owner schema and domain, verify authority and execute the canonical transition. JSON boundaries reject malformed UTF-8, unpaired surrogates, duplicate decoded object member names (including nested objects) and ambiguous framing before lossy parsing or owner effects; enforce contract-specific field names, absence, size and exact numeric domains. Use applicable original native parsers and owner contracts; a post-decoding schema check cannot establish wire validity. Normalize only when explicitly defined for that input by its owner, never as a silent repair of an invalid identity or command. Parsing, DTOs, client checks and generated types do not grant authority. A recipient is a purpose-limited DSH Order contact snapshot, never a new purchasing account or payment principal.

An originating owner commits its lawful transition and a durable stable handoff identity. The receiving owner validates its own authority, performs its own idempotent transition and exposes durable readback. Timeouts, missing acknowledgments and partial effects are reconciled before retrying; no duplicate Order, credit, cash liability, entitlement or assignment. No consumer or cache may declare success for a missing owner effect. See [failure contract](safety.md#failure-contract-cross-owner-degraded-state-and-evidence).

## Runtime ownership and composition

One canonical runtime authority per responsibility and mutable state in each environment; no parallel shadow runtime or independent effective configuration for the same responsibility. Multiple instances of the same admitted implementation are not independent authorities when they preserve the owner contract and coordinate concurrent effects through the canonical state and invariants. Readiness requires actually usable dependencies, configuration and owner state, not a configured endpoint, running process or healthy container alone. Recovery must establish canonical owner readback. Exact ports, executable versions, containers, configuration and environment composition remain with executable source and [infrastructure](../infra/README.md), not duplicated here. Use [engineering acceptance](engineering.md) and [safety](safety.md) for evidence and protected effects.

## Search, reporting and analytics are authorized projections, not competing writers

Search, reporting, aggregation and intelligence consume authorized owner facts; underlying queries, filters and complete counts are owner-backed or explicitly bounded derived reads. Cross-owner reports combine lawful versioned readbacks and show lag or uncertainty rather than inventing a consistent instant. WLT alone closes financial periods and settlements. Operator UI owns presentation and may deep-link only to an actually authorized record. Exports, thumbnails, contact search and activity feeds never widen source permissions, disclose private identifiers through URLs or logs, or fabricate historical events.

No automatic analytics SDK, warehouse, global search, always-on socket, custom cache or AI provider follows from a historical requirements pack. Establish distinct need, privacy, latency, recoverability and measurable outcome before adoption.

### Measurement integrity and intelligence admission

Prefer the actual committed owner record and operation identity. Capture a separate observation (for example search attempt, impression or click) only when necessary. Define producer, purpose, schema/version, stable event identity, occurrence and receipt time, permitted scope/fields, retry/deduplication, retention, deletion and recovery. Detect missing, duplicate and late evidence; isolate synthetic data. Optional measurement failure cannot silently prevent lawful commerce or turn failure into reported success.

Each material metric has one versioned definition: sources, event/status qualification, distinct counting unit (parent versus Store Order), period/timezone, city/Store/actor scope, population, numerator/denominator, exclusions, units, completeness and freshness. Never compare a loaded page with full-population counts. Distinguish zero, unknown, unavailable, unobserved, partial, stale and not applicable; an unknown or zero denominator is not zero-percent performance. Prove reproducibility from actual owner facts, isolation, deduplication, correction and recovery. Rebuilding a projection cannot rewrite Order, inventory or ledger history.

Minimize PII, precise location, raw search terms, direct identifiers and confidential peer costs; identifiable cross-Merchant data is not a public metric. Collection of sensitive observations requires documented purpose, lawful access, retention and deletion. Suppress small-cohort disclosure when needed.

Progress from factual reads and deterministic diagnostics to recommendations, prediction and automation only when the capability warrants it. A recommendation states scope, source/as-of time, reason, limits, proposed action and accountable owner. Distinguish observation, estimate, forecast and achieved result. Prediction/optimization requires a defined outcome, adequate representative data, uncertainty, separated evaluation data and comparison with a simpler baseline; test cold-start, drift, error cost and affected groups. If proof is insufficient, expose the limitation or use a safe supported deterministic behavior. No universal data threshold or mandatory model stack.

### Optional intelligence and core independence

**BThwani is a smart platform with a core entirely independent of artificial intelligence. AI enhances its capabilities without becoming an architectural, functional or operational dependency of any current or future core function.** This is a binding architectural invariant, not a claim of current implementation acceptance. It applies to every admitted business owner, including any future service, and every ordinary actor workflow.

The core owns and executes its required data, permissions, business rules, transactions and workflows deterministically through its original contracts. AI-specific models, inference, providers, credentials, budgets, embeddings and optional processing are not prerequisites for core build, startup, readiness, ordinary operation or recovery. Core functions must remain usable and preserve their full admitted correctness, security and durable outcomes when AI is disabled, unconfigured, unavailable or has zero budget. Isolate optional AI failure and resource consumption from the core; only the enhancement itself may become explicitly unavailable. Do not replace an admitted native workflow with an AI-only route, require hidden AI work or weaken owner controls to maintain availability.

Prefer deterministic owner operations and established queries; admit model-assisted enhancements only when a demonstrated outcome warrants them. AI is an optional bounded aid, not a business owner, authority, consent or transaction. Provider integrations and tools consume the original owner contracts; they cannot establish alternative data, mutation, policy or financial authority. Assign any necessary conversation, preference or technical consumption state to one demonstrated owner with explicit purpose and lifecycle; do not create speculative storage, service or workflow engines.

Any consequential price, inventory, purchase, financial, permission or customer-facing effect requires actual owner action authority, validation, version, idempotency and durable readback. Automatic actions require express bounded admission, deterministic policy, audit, stop/recovery and negative tests. Model and provider choices follow actual outcome, cost and risk evidence, not a fixed stack. Apply [optional model, tool and resource safeguards](safety.md#optional-model-tool-and-resource-safeguards) and [engineering acceptance](engineering.md#capability-scoped-implementation-acceptance-before-global-cutover). No parallel business or engineering workflow.

## Canonical architecture diagram (C4 boundary)

*Target contract and ownership boundaries only — not proof of deployed runtime or global acceptance.*

```mermaid
flowchart LR
  subgraph Surfaces["Actor-Facing Surfaces (Presentation Only — Zero BFF)"]
    Cust["Customer (Web / Android)"]
    Merch["Merchant (Web / Android)"]
    Capt["Captain (Web / Android)"]
    Oper["Operator Control Panel (Web)"]
  end

  subgraph Owners["Canonical Business Owners (Direct Admitted Contracts)"]
    ID["Identity Owner\nActors, Sessions, Roles, Grants"]
    DSH["DSH Owner\nStores, Catalog, Cart, Quote, Orders, Fulfillment, HR"]
    WLT["WLT Owner\nAgreements, Ledger, Allocation, COD, Settlement"]
  end

  subgraph Persistence["Isolated Owner Persistence (No Cross-Owner SQL)"]
    DB_ID[("Identity PostgreSQL")]
    DB_DSH[("DSH PostgreSQL")]
    DB_WLT[("WLT PostgreSQL")]
  end

  Rails["External Financial Rails\n(WireMock in Dev / Approved Providers)"]

  Cust --> ID & DSH & WLT
  Merch --> ID & DSH & WLT
  Capt --> ID & DSH & WLT
  Oper --> ID & DSH & WLT

  DSH -. "Verify Actor / Grant" .-> ID
  WLT -. "Verify Actor / Grant" .-> ID
  WLT -. "Verify Store Standing & Intent" .-> DSH
  DSH -. "Request Payment Allocation / Readback" .-> WLT

  ID --> DB_ID
  DSH --> DB_DSH
  WLT --> DB_WLT
  WLT --> Rails
```

## Acceptance boundary

This architecture defines owner law, not proof of deployed SQL, APIs, Direct commerce, routing or subscription readiness. Acceptance requires applicable owner tests, negative authorization and durable effects under [engineering](engineering.md) and [safety](safety.md). No external reviewer staffing requirement substitutes for evidence or blocks authorized development merely by absence.
