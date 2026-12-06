# BThwani — Repository Placement and Ownership

STATUS: ACTIVE_FOR_PROGRESSIVE_DEVELOPMENT
SEMANTIC_SCOPE: canonical repository tree, module/feature/file organization, naming, dependency boundaries and consumer cutover.

This file owns the target repository structure and physical placement, not business policy, execution permission or acceptance. Follow [AGENTS.md](AGENTS.md) for execution, the [governance index](governance/README.md) for decision owners, [architecture](governance/architecture.md) for service ownership and [engineering](governance/engineering.md) for lifecycle and acceptance.

## Canonical paths

**Human-approved 2026-12-06 — strict boundaries, canonical placement, high cohesion, low coupling, native conventions and minimum necessary structure.** The target is an owner-oriented monorepo with feature-oriented presentation and owner-contract-first integration. This is the sole physical placement standard, not a parallel architecture, generator, task registry or proof of current implementation.

Use five views of the same source: repository roots, component/module boundaries, feature/domain cohesion, internal file organization, and dependency/consumer direction. Each authored path must fit all five. The trees below are placement grammars: literal paths are canonical for admitted responsibilities; `<name>` is a descriptive variable, `*` is a file pattern, and `[optional]` means create only for an established native or semantic need. Names listed as current owners are not proof that their implementation is sound. A future owner requires its actual [architecture admission](governance/architecture.md); update affected native manifests, contracts, guards and consumers in the same authorized change. No empty skeleton, file quota or package per concept is required.

```text
samrim/
├── apps/
│   ├── customer/
│   ├── merchant/
│   ├── captain/
│   └── control-panel/
├── services/
│   ├── identity/
│   ├── dsh/
│   └── wlt/
├── packages/
│   ├── design-system/
│   ├── tamagui-config/
│   ├── device-readiness/
│   ├── http-json/
│   └── mutation-recovery/
├── governance/
├── specs/
├── docs/
│   ├── README.md
│   └── reference/
├── infra/
├── tests/
├── tools/
│   ├── dev/
│   ├── mobile/
│   └── security/
├── patches/ [optional, actual locked patches only]
├── .github/
├── .agents/skills/speckit-*/
├── .specify/
├── AGENTS.md
├── REPOSITORY-STRUCTURE.md
├── README.md
├── package.json
├── pnpm-workspace.yaml
├── pnpm-lock.yaml
├── nx.json
├── tsconfig.base.json
├── biome.json
├── knip.jsonc
├── .node-version
├── .go-version
├── .graphifyignore
├── .editorconfig
├── .gitattributes
├── .gitignore
├── .coderabbit.yaml
└── sonar-project.properties
```

The native workspace, owner manifests and actual tool configuration remain the executable source of membership, dependencies, versions and effective settings; the tree describes placement, not a second maintained executable inventory. Route root changes here only when their responsibility or placement changes.


| Path | Responsibility |
| --- | --- |
| AGENTS.md | Repository execution entry and routing to authoritative owners |
| REPOSITORY-STRUCTURE.md | Repository placement and dependency boundaries |
| governance/ | Single active durable semantic governance; its index owns governance cutover |
| README.md | Current development onboarding and operations navigation |
| docs/README.md | Single documentation navigation index |
| docs/reference/ | Nonbinding research and unique historical evidence; engineering-references.md is the canonical external reference catalog |
| .agents/skills/speckit-*/SKILL.md | Official Spec Kit Codex skills managed by its installed integration |
| .specify/ | Official Spec Kit managed assets, configuration and derived project constitution |
| specs/ | Project-owned derived specifications, plans, tasks and applicable evidence |
| .github/ | Native CI, security and integration configuration |
| package.json, pnpm-workspace.yaml, pnpm-lock.yaml, nx.json | Single workspace dependency and native task graph |
| .node-version, .go-version | Single exact runtime pin per tool |
| tsconfig.base.json, biome.json, knip.jsonc, .editorconfig, .gitattributes, .gitignore | Shared type, lint, dependency discovery, encoding and exclusion configuration |
| services/{identity,dsh,wlt}/ | Three canonical business-service source owners |
| apps/{customer,merchant,captain,control-panel}/ | Four actor presentation hosts; control-panel is Operator |
| packages/design-system/ | Authored brand and semantic color source with reproducible browser CSS projection |
| packages/tamagui-config/ | Expo renderer configuration and minimal native appearance controller consuming brand semantics |
| packages/device-readiness/ | Shared technical device and route-readiness behavior |
| packages/http-json/ | Shared domain-neutral HTTP/JSON transport mechanics |
| packages/mutation-recovery/ | Shared native/browser recovery storage, digest and lock mechanics; app and service owners retain command semantics |
| packages/<purpose>/ | Domain-neutral public source with actual multi-owner consumers; no business-owner dependency |
| tools/dev/ | Shared development lifecycle and source/contract/coverage/placement tools, operations documentation |
| tools/mobile/ | Native configuration, registered identities, renderer, route and platform-source verification |
| tools/security/ | Shared source-security checks and regression fixtures |
| infra/ | Environment-owned compose.yaml, configuration example and operating documentation |
| .graphifyignore, .coderabbit.yaml, sonar-project.properties | Original Graphify corpus exclusion, CodeRabbit and Sonar configuration; no alternate checker or inventory |
| patches/ | Necessary exact-version dependency patches referenced by the frozen pnpm graph (including currently admitted Ant Design CSP and Picomatch security patches); actual membership and versions remain in the lock/config |
| tests/ | Cross-owner or infrastructure integration proof; focused tests remain with their implementation owners |

Keep official Spec Kit managed assets at their original paths; update only through authorized official releases. The project constitution and specifications route to canonical owners. Do not create a duplicate local skill hierarchy. See [execution entry](AGENTS.md#6-mandatory-evidence-and-acceptance) for tool applicability, use and official update boundaries.

Generated graph/index artifacts, build outputs, dependencies, coverage, credentials and disposable evidence follow their existing tool/ignore rules. They are not separately authored business facts. Do not add parallel indexes, registries, runners, governance roots or synchronization paths. Archived donor source is read-only, not an active implementation.

## Application and renderer boundaries

Follow [platform](governance/platform.md) for Customer/Merchant/Captain/Operator, Store and protected external identities. No new client/partner aliases or duplicate actor/Store engine. Changes to external IDs, EAS, deep links, signing and historical financial/legal identifiers require authorized consumer transition.


### Presentation host reference trees

```text
apps/{customer,merchant,captain}/
├── app/
│   ├── _layout.tsx
│   ├── index.tsx or actual route entry
│   ├── (tabs)/ [optional native route group]
│   └── <route>/ [native route files]
├── src/
│   ├── features/<capability>/
│   │   ├── <responsibility>.tsx or .ts
│   │   ├── <responsibility>.test.mjs [optional]
│   │   └── <admitted-tier>/ [optional, see table below]
│   ├── components/ [optional]
│   └── providers/ [optional]
├── assets/ [as consumed by actual app]
├── public/ [optional Expo web static assets]
├── tests/ [optional cross-feature app tests]
├── app.config.ts
├── metro.config.cjs
├── mobile.config.json
├── eas.json
├── package.json
└── tsconfig.json

apps/control-panel/
├── app/
│   ├── layout.tsx
│   ├── page.tsx
│   ├── error.tsx / not-found.tsx / global-error.tsx [as needed]
│   └── (workspace)/<route>/ [native Next route files]
├── src/
│   ├── features/<capability>/
│   ├── components/ [optional]
│   ├── providers/ [optional]
│   └── server/ [only demonstrated native server responsibilities]
├── public/ [optional static assets]
├── tests/ [optional cross-feature app tests]
├── next.config.mjs
├── proxy.ts [only actual native framework responsibility]
├── project.json
├── package.json
└── tsconfig.json
```

Use one root `app/` per host. Expo and Next also support alternative source-root conventions; the root choice here is BThwani policy, not a universal framework requirement. In Expo a second `src/app/` can override the root, so do not introduce one. Follow the installed framework for layouts, dynamic segments, grouping, platform selection, native metadata and error conventions; do not move or rename routes without checking URL/deep-link and external-identity consumers. Route files may contain simple cohesive presentation directly; extract substantial feature behavior to its owner, not into mandatory one-line wrappers. Do not introduce a second routing tree, navigation authority, app-specific copy of an owner contract or business logic in route admission.

### Feature placement and decomposition

```text
src/features/<capability>/
├── <meaningful-responsibility>.ts(x)
├── <meaningful-responsibility>.test.mjs [optional]
├── screens/ [optional]
├── components/ [optional]
├── hooks/ [optional]
├── queries/ [optional]
├── mappers/ [optional]
├── state/ [optional]
└── tests/ [optional]
```

| Placement | Use only when it owns this distinct need | Not its responsibility |
| --- | --- | --- |
| Feature root | Small cohesive feature files and adjacent tests; flat until grouping adds clarity | Catch-all for unrelated domains or new feature roots |
| screens/ | Full-screen composition when independent reusable/testable orchestration merits extraction from route | Second route tree or business authority |
| components/ | Cohesive visual controls and interactions within the feature | Authoritative pricing, eligibility, financial or access decisions |
| hooks/ | Reusable or sufficiently complex UI lifecycle/interaction behavior | Duplicate fetch SDK, global fact store or another decision engine |
| queries/ | Actual owner-call orchestration, cache identity, invalidation and async state where useful | Reimplement endpoint, wire DTO or independent fact writer |
| mappers/ | Necessary explicit wire-to-view derivation, units/formatting for presentation | Alter owner identity, meaning, rights or amounts |
| state/ | Cohesive client-only interaction state or bounded derived view/cache state not adequately expressed locally | Authority over durable data, grants or transaction outcomes |
| tests/ | Feature proof whose grouping has value; otherwise colocate | Parallel test runner, duplicate fixtures or acceptance authority |
| App src/components/ | Actual reuse across features of the same app | Another design-system or generic business helper |
| App src/providers/ | Real shared context/lifecycle, with scoped ownership and reset | Multiple session owners, redundant state/cache providers |
| Operator src/server/ | Necessary native server-rendering or boundary behavior only; existing guard permits named auth/clients/transport subtiers when needed | Business/session relay, app-private owner SDK, direct database or replacement BFF |
| App tests/ | App-wide and cross-feature proof not naturally owned by one feature | Duplicate owner API tests without additional proof |

Prefer a flat feature when related files are easy to discover and change together. Introduce a permitted tier only when there is a coherent group with distinct consumers or lifecycle, a useful navigation or test boundary, or a demonstrated dependency problem. Do not add folders for a single file just to mimic another feature. A nested group below a permitted tier needs the same cohesion proof; never create nested feature roots. Compare equivalent responsibilities across the four apps without forcing equal directories, routes or file counts. Keep actor-specific experience local; promote domain-neutral reusable mechanics only after proving actual need and independence. Keep app-level tests and assets outside the route root where the router would interpret them as routes.

- Each app uses one app/ route root with actual Expo Router or Next App Router conventions, never src/app/. Preserve route parameters, metadata, links, accessibility, authorization and error states. A simple route-local component is legal; substantial presentation belongs to its feature.
- Feature source is src/features/<lowercase-kebab-capability>/ with meaningful lowercase-kebab-case files/directories and standard platform/test suffixes. Optional first tiers: screens/, components/, hooks/, queries/, mappers/, state/, tests/. No empty scaffolds, forced identical structures, nested feature roots or generic common/shared/misc/legacy/new/v2/partners buckets.
- App-local src/components/ and src/providers/ are optional, justified by reuse. Prefer feature locality; avoid feature cycles. Actual cross-app reuse belongs to a domain-neutral package with a private manifest, explicit public exports and at least two actual source-owner consumers.
- Operator route composition is apps/control-panel/app/(workspace)/. Owner-facing clients belong to the corresponding service public clients; application source composes presentation and uses the original owner contracts. Under [direct owner access](governance/architecture.md#cross-owner-consistency-and-boundaries), Next app/api/ and Expo +api.ts business/session forwarding handlers are transitional removal debt, not legal placement for new or expanded BFF capabilities. Transfer protections and consumers before deleting existing routes and associated server transport; no renamed relay, app-private owner SDK, or Expo import of Operator server source.
- Apps import their own code and approved public package/owner client exports only. No bare app-package imports, app-to-app private paths, relative escapes, private backend/database/contracts/clients subpaths, private renderer imports or computed-import bypasses. Shared packages do not become business engines.
- Brand roles originate in design-system; Expo consumes through tamagui-config, Operator through Ant Design projection. Renderer-native components remain local; no second palette or component engine. Native Expo/Metro tooling remains the owner of resolved configuration.

Use existing [application boundaries](tools/mobile/verify-application-boundaries.mjs) and [registered app identity](tools/mobile/verify-app-identity.mjs) checks. The application boundary guard uses native Babel AST analysis and owner package exports; its source and directory coverage includes untracked authored source but is not complete dynamic dependency, binary or runtime authorization proof.

## Service and contract placement

The three service boundaries, including bounded DSH employee administration, belong to [architecture](governance/architecture.md). No fourth HR, commerce or finance service. Each owner retains its README, private @bthwani/<owner> package, root-derived strict TypeScript configuration, actual frozen-lock importer and public contract-derived clients/index.ts export.


### Owner module reference tree

```text
services/<owner>/
├── backend/
│   ├── cmd/<owner>/
│   │   ├── main.go
│   │   ├── *.go [optional composition/entry wiring]
│   │   └── *_test.go [optional command/integration tests]
│   ├── internal/<domain>/
│   │   ├── *.go
│   │   ├── *_test.go
│   │   └── <cohesive-package>/ [optional, actual package boundary]
│   ├── go.mod
│   ├── go.sum
│   ├── Dockerfile
│   └── project.json [as required by native task graph]
├── contracts/openapi/
│   ├── <owner>.openapi.yaml
│   └── paths/<domain>.yaml [flat referenced fragments]
├── database/
│   ├── schema/NN_domain.sql
│   ├── access/00_runtime.sql [Identity/DSH only]
│   └── sandbox/NN_domain.sql [WLT only, synthetic]
├── clients/
│   ├── index.ts
│   ├── generated/<owner>-operations.ts
│   ├── *.ts
│   ├── *.test.mjs [owner tests]
│   └── README.md [when needed]
├── README.md
├── .dockerignore
├── package.json
└── tsconfig.json
```

The command package is the executable composition root: configuration admission, resource construction, route wiring, lifecycle and command-specific tests. Actual reusable domain decisions belong in the appropriate internal package, not in a command-specific alternative implementation. Internal packages group behavior, invariants and consumers that must change together. A separate package must earn its boundary through distinct cohesion, direction of dependencies, testability, state or trust requirements. Use concise lowercase Go identifiers (no underscores/hyphens in package names); do not split a package merely because it contains many files. Do not import another service's private Go or SQL; use the owner contract at the actual boundary. Do not create generic controller/service/repository/handler/model layers or a package per operation by default. Within a cohesive package a domain-named file, `http.go`, `postgres.go`, `validation.go` and adjacent tests may be appropriate; these are examples, not compulsory files. Merge small tightly coupled units where it improves cohesion. Split where independent invariants or direction justify it; retain atomic operations, one decision and one writer under the architecture owner.

Route each domain to the semantic owner, not a prescribed package count: Identity admission/session/credential/permission behavior to Identity; Store/catalog/Offer/stock/cart/Order/serviceability/fulfillment/dispatch/operational policy/bounded HR to DSH; commercial agreement/fee/wallet/funding/collection/ledger/exposure/settlement/payout to WLT. Use the [actual architecture authority](governance/architecture.md#one-author-one-engine-one-effective-truth) and [domain index](governance/README.md) for exact rights and responsibility; this is a placement summary, not new domain law. A feature, channel, role or different transport never implies another business engine.

| Area | Legal placement | Rejected drift |
| --- | --- | --- |
| Go entry | services/<owner>/backend/cmd/<owner>/*.go; owner-local go.mod, Dockerfile and Nx target as needed | Go at backend root, foreign service command, empty backend or duplicate service |
| Go domains | backend/internal/<domain>/**/*.go; meaningful lowercase package names | generic framework-layer quotas, misc, legacy, partners, private owner-crossing source |
| Fresh SQL | services/<owner>/database/schema/NN_domain.sql | backend SQL, unnamed/duplicate baselines, experimental migration histories |
| Dedicated Identity and DSH serving ACLs | services/{identity,dsh}/database/access/00_runtime.sql; explicitly applied by each database owner after its baseline | serving-time grants, duplicate schema definitions, credentials or broad fixture access |
| Synthetic WLT SQL | services/wlt/database/sandbox/NN_domain.sql | production financial commands hidden in fixtures, another owner's sandbox |
| OpenAPI | contracts/openapi/<owner>.openapi.yaml; flat paths/<domain>.yaml for cohesive operations | second entrypoint/catalog, path/ directory, unreferenced or unjustified empty fragments |
| Public client | clients/index.ts with owner-local contract-derived source and tests | app-authored duplicate DTO/SDK or cross-owner private imports |

[API-01](governance/engineering.md#api-01--openapi-organization-and-semantic-equivalence-gate) governs contract semantics and generated parity. Reference each executable domain fragment from its sole entrypoint, regenerate derived clients/manifests, and preserve strict schema, references, unique path/method/operationId, security/error contracts and actual backend/client parity. The [donor OpenAPI inventory](docs/reference/OPENAPI-DONOR-CONTRACT-INVENTORY.md) is historical provenance, not an operation quota or executable source. Place owner tests alongside the responsibility and cross-owner proof in tests/.

### Contracts, public SDKs and persistence

Keep one executable OpenAPI root per service. Domain fragments group cohesive Path Items; no compulsory one-file-per-route split or separate handwritten API catalog. Put reusable contract definitions in the smallest compatible location admitted by API-01, not independent duplicate types for each consumer. Validate references and regenerate the actual operation projection through the existing owner generator. Generated files are derived artifacts, never edited as independent source. Put public operation functions, exact transport admission, response decoding and errors in the corresponding owner clients. The explicit package root export is the single public entrypoint; generated/internal files remain private implementation. Share transport or validation within the owner only where its semantics actually coincide; domain-neutral mechanics can use admitted shared packages. No app-private SDK or DTO mirror. Distinguish wire types from justified, explicitly derived view models and persistence representations. The contract owns the public representation, not every internal type.

Number SQL files for dependency order, group related schema objects/invariants, and verify native load order, cross-file references, indexes, functions, constraints and grants with actual PostgreSQL. Serving access for Identity/DSH follows the dedicated access script; WLT permissions remain in its owner baseline with synthetic sandbox SQL separate from product writes. Never encode the same schema twice for tests; fixtures populate the existing baseline. Preserve applicable authorization and retained data through the actual owner lifecycle.

[SQL-01](governance/engineering.md#sql-01--safe-one-baseline-per-owner-fresh-bootstrap-protected-upgrades) owns baseline-first, authorized synthetic refoundation and protected upgrades. Update the sole owner database/schema/ baseline and reconcile ordered loading and consumers. New database/migrations/ files are not admitted in this phase; synthetic data alone does not require a migration history. Fresh baseline is not replay over existing schema; protected continuity obligations follow the separately authorized compatible transition.

## Shared packages and generated artifacts

```text
packages/<purpose>/
├── src/
│   ├── index.ts
│   ├── <cohesive-responsibility>.ts(x)
│   └── *.test.mjs [optional colocated tests]
├── tools/ [optional package-owned generator/tests]
├── package.json
└── tsconfig.json
```

Explicit public exports are declared once by the private matching package manifest; no wildcard escape, hidden application consumer or relative import across owners. A root index is a deliberate API boundary, not a reason to introduce intermediate barrels at every directory. Package-specific tools stay with the package unless genuinely shared. Design-system owns brand/semantic definitions and its generated CSS projection; tamagui-config consumes those semantics in Expo and owns admitted renderer integration. The existing device-readiness and http-json packages own distinct technical mechanics; no domain rules or data stores, and no dependency on business-owner clients from domain-neutral packages. Other packages require actual multi-owner use (at least two real source-owner consumers), a stable domain-neutral responsibility and proof that locality is insufficient. Native renderer variants are legitimate if their behavior is equivalent where required and actual platforms need distinct implementation. Generated theme CSS, API metadata, native framework output, dependency and coverage artifacts keep their original provenance; never promote generated copies to independent authored facts.

## Infrastructure, tools, tests and instructions

```text
infra/
├── compose.yaml
├── .env.example
└── README.md
tests/
├── infra/
│   └── <actual-integration-fixture-or-test>
└── <cross-owner-or-runtime-scope>/
tools/
├── dev/
│   ├── git-hooks/
│   └── <shared-native-tool-or-test>
├── mobile/
│   ├── assets/ [only registered tool-owned assets]
│   └── <platform-config-or-check>
└── security/
    └── <security-check-or-test>
.github/
├── workflows/
│   ├── ci.yml
│   ├── codeql.yml
│   └── security.yml
└── pull_request_template.md
governance/
└── <canonical-owner>.md
specs/<feature>/ [native derived artifacts]
docs/reference/
└── <unique-reference-or-historical-evidence>
```

The governance file inventory and responsibilities are owned by [governance/README.md](governance/README.md); the [instruction standard](governance/instruction-architecture.md) owns instruction placement and maintenance. Do not create a second policy tree or duplicate their file lists here. Keep original Spec Kit assets and project-derived specifications in their existing roots. Native GitHub workflow definitions own CI orchestration; package commands and owner tools own actual tests. Tool-owned source, documentation, fixture assets and tests stay together where their lifecycle is shared. Use root tests/ for genuinely cross-owner, runtime or infrastructure scenarios, including isolated payment-provider fixtures; a runtime test that spans an entire app and its owner integration may belong here, not under a second app source tree. Keep single-owner unit, contract, storage and feature tests near the source or native owner test entrypoint. Reuse the same owner test command locally and in CI; no alternative test directory/runner for equivalent proof. Follow [runtime and isolation](governance/engineering.md#repository-checks-and-isolated-runtime-acceptance) for actual environment scope. No duplicate deployment config, temporary runtime data or private credentials in authored placement.

## Naming and internal file organization

Use exact canonical Git casing across Windows/Linux. Root names and special framework/native names are literal, not aliases. Use meaningful lower-kebab-case authored TS/TSX/JS filenames and feature folders, standard .native/.web/.android/.ios and .test/.spec suffixes where supported, native Go lowercase package names and Go file/test suffixes, numbered snake_case SQL filenames, and flat lower-kebab-case OpenAPI fragments. Preserve required framework names, actual asset conventions, public external identifiers and protected history. Identifier names in code follow native language convention (e.g. React components PascalCase, Go exported names as needed); filenames are not a reason to change contract values. Reject generic buckets, suffix versions and duplicate synonyms used to hide obsolete responsibilities. Rename only when necessary and reconcile actual import resolution, exports, route names, generated sources, build/test inputs, configuration, Git casing and dynamic consumers.

| Source kind | Required internal cohesion and organization | Native proof and rejected drift |
| --- | --- | --- |
| TS/JS/TSX | Direct imports, types/values in the owner scope, cohesive exports, bounded side effects; component composition, hooks, events and render state retain appropriate lifecycle; model mappings explicit | Native Biome/typecheck/build/tests; no duplicate DTO, authoritative decision in UI, hidden module-loader escape, pass-through export chain or unbounded effect |
| Go | Meaningful package, explicit dependencies, cohesive types and operations, actual wire/authorization/persistence boundaries and error behavior; composition separated from reusable domain when needed | gofmt, native Go build/test and applicable race/integration; no cyclic package graph, blanket interface layers or duplicate decision/writer |
| SQL | Related schema objects and constraints in numbered load order; explicit references, keys, checks, functions, grants and atomic owner semantics | Native PostgreSQL bootstrap/constraints/transaction tests; no duplicate schema, fixture-driven authority or alternate writer |
| OpenAPI | One rooted referenced operation contract, unique path/method/operationId, owned reusable schemas, parameters, responses and security; no orphan fragments | API-01, pinned Redocly and generated parity; no independently maintained duplicate contract |
| Config/manifests/workflows | Native syntax and exact owner scope, coherent effective resolution, explicit references and reproducible generation; no credentials | Native resolver/config validation and existing security/CI tests; no shadow defaults, duplicate workspace graph, runner or silent fallback |
| Tests/fixtures | Intent, setup of known owner state, operation, assertions of expected outcome and appropriate negative/durable/recovery evidence; isolate and cleanup according to actual risk | Original test discovery and execution; no weakened assertions, shared retained state or fake owner result |
| Markdown/instructions | Normative responsibility, authority routing and clear scoped rules; use links to current owner; keep historical evidence nonbinding | Existing links and substantive review under instruction architecture; no duplicated policy or operational state registry |
| Generated/assets | Proven source, reproducible transformation or authorized asset provenance, correct native consumer and lifecycle | Existing generators, parity and consumer verification; no manual conflicting edits or duplicate source |

This is a semantic organization standard, not a mandated textual order of imports/types/constants/functions across all languages. Use native formatter/compiler conventions. Move declarations or extract functions only when it improves comprehension, actual cohesion, testing or necessary boundary enforcement. Do not apply arbitrary maximum lines, fixed module counts or automatic splitting.

## Dependency and consumer boundaries

Here arrows mean the source on the left consumes the interface on the right, never an authority transfer.

| Consumer | Admitted dependency | Rejected dependency |
| --- | --- | --- |
| App route/feature | Its own cohesive source, approved explicit public shared exports and service root clients | Another app, service-private implementation or DB, app-private duplicate SDK, computed/private import escape |
| App feature | Same-app distinct feature API where actual composition requires it; prefer local ownership, no cycles | Circular features, indirect business decision or duplicated data writer |
| Service public client | Own canonical contract-derived source and approved domain-neutral packages | Another owner's private source, renderer, app source or independently authored replacement contract |
| Service backend | Its own command/internal packages, own DB and authorized original peer APIs | Foreign database, private code or proxy merely forwarding original peer contract |
| Shared package | Own code, admitted domain-neutral public dependencies and its authorized native renderer integration | Any app or business-owner client, incompatible renderer, second business engine |
| Build/test/tool | Original owner source/fixtures via actual authorized test or build boundary | Product runtime depending on engineering tools or a fixture/sandbox as authoritative data |
| Generated artifact / read projection | Original source/owner facts and explicit derivation contract | Independent mutation/decision authority, self-authored conflicting schema or untracked provenance |

Trace actual direct/dynamic consumers and runtime dispatch, not only import paths. API-level interactions between services can be legitimate in both directions when the contracts, transactions and failure/recovery rules are lawful; do not conflate this with source-import cycles or cross-owner persistence. Preserve necessary independent validation at the wire, authorization and persistence boundaries. Logical unity does not require a single physical process, file or class. Consult [architecture](governance/architecture.md#cross-owner-consistency-and-boundaries) and [safety](governance/safety.md#software-and-supply-chain-safeguards) for those invariants.

## Cohesion, decomposition and structural anti-patterns

For every component, identify the actual decision/fact, inputs/outputs, writer, dependencies, consumers and change reasons. Group behavior that changes together; split only when distinct necessary responsibilities have independent invariants, lifecycles, access or consumers and the separation improves direction/testability. Merge fragmented units when they have one responsibility and the extra layers provide no independent value. A large cohesive file/package may be correct; a short wrapper may be redundant. Do not split atomic persistence or shared authorization simply to match a diagram. Inspect equivalent responsibilities across components and every affected file's internal declarations, exports and reachable behavior.

| Observed condition | Structural disposition under the engineering owner |
| --- | --- |
| Two active sources of the same fact, policy, writer, engine, contract or effective setting | Trace and transfer all required consumers and effects to the canonical owner; delete the proven losing path, not rename it |
| Distinct necessary behavior mixed with unrelated responsibilities | Reconstruct the necessary affected foundation around cohesive boundaries |
| Any forwarding-only file, function, layer or export chain between a consumer and its admitted original interface | Transfer consumers to that original interface; remove the entire losing path under ZERO INTERMEDIARIES, not a new shared relay |
| Dead/obsolete paths, unused exports or orphaned fixtures | Prove absence of direct, indirect, dynamic, runtime and retained-rights consumers before deletion |
| Equivalent feature organized differently across apps | Reconcile unjustified variation; preserve real actor, platform and trust-boundary differences |
| Multiple authorized commands, generated projections, replicas or independent safety checks | Keep when actual distinct responsibility or canonical derivation is evidenced; not parallel authority |
| Uncertain ownership or dependency | Investigate; unknown is neither KEEP proof nor DELETE authority |
## Dependency and runtime placement

pnpm and Nx own the workspace task graph. Contract changes invalidate actual owner backend and client consumers; owner schema and WLT sandbox changes invalidate that backend. New paths must be included in affected routing. Next .next/types belongs to Operator typecheck. Evidence uses verified base/head, affected targets and required direct tests; cache or graph membership is not behavioral proof.

Keep one [environment Compose definition](infra/compose.yaml), with separate owner Dockerfiles, under the [single live development environment law](governance/engineering.md#repository-checks-and-isolated-runtime-acceptance). [Infrastructure](infra/README.md) documents the Surface application runtime, Lenovo Docker backend, native delivery, database isolation and provenance. Do not recreate the retired remote application launcher or source mirror. Missing Compose or owner Dockerfiles are open foundation defects, not operational proof. [Data lifecycle](governance/engineering.md#local-development-data-lifecycle) owns protected state and runtime requirements.

Place synthetic bootstrap/seed and fixtures at the actual owner commands/domain; WLT sandbox SQL remains separate. Cross-owner tests live in tests/. No duplicate fixture writer, seed system, schema loader, store or deployment registry. Local sensitive state, logs, backups, screenshots and coordination artifacts are not build inputs or policy. Before removing them, respect actual retention, recovery, consumers and authority.

## Placement and simplification law

Every authored component requires a current distinct responsibility, one accountable owner, a correct meaningful name and placement, an actual consumer or native entrypoint, its applicable source contract and verification. Apply the [ZERO INTERMEDIARIES and direct canonical access law](governance/architecture.md#one-author-one-engine-one-effective-truth) before creation or retention. Consumers import/call the original allowed owner interface directly. Within the same owner, use the actual defining module rather than a forwarding file, function or export chain. Across owners, use the original declared public package/client or owner API, never bypass private boundaries. This applies equally to routes, features, hooks, DTOs, Go packages, SQL, scripts, test helpers, configuration and documentation; no new alias, barrel, wrapper, proxy, adapter, facade, bridge, relay, duplicate SDK, mirror contract, shadow configuration, speculative scaffold, runner or registry that inserts a second path to an existing responsibility.

One native framework route/entrypoint, an explicitly declared public package boundary (including its index.ts), a generated contract projection and an actual distinct owner-local composition or protection are not forwarding-only files merely because they delegate. Their placement must follow the canonical native or owner interface and actual consumers. A feature hook managing interaction lifecycle or a mapper expressing a genuine wire-to-view distinction belongs to the feature, not to a new transport/decision layer. A required independent responsibility must be placed with its actual owner; a deficiency in a source is corrected there. No blanket exemption by name, security, compatibility, centralization or convenience. Keep protected state, session, CSRF, authorization, isolation and recovery at their established boundaries; follow the architecture owner and [safety](governance/safety.md#software-and-supply-chain-safeguards) for authorized native transport. One effective configuration contract per owner and trust boundary; reject ambiguous/missing required inputs rather than implicit fallback. No application-host business/session relay, even temporarily introduced as a new implementation.

For structural review, trace each import/export, call, route, generated entry, runtime registration, configuration resolution and dynamic consumer through the actual definition and effect. A file that merely forwards or renames an accessible original interface has no independent placement entitlement. Redirect every authorized consumer to the correct original boundary and remove all proven losing files, exports, aliases, tests/configuration references and derived artifacts under the engineering owner. A native public entrypoint is not a license for additional internal re-export chains; a framework-reserved file name is not proof of actual need. Never classify by file name, length or a count of hops alone. Preserve legitimately distinct behavior and required boundary checks; the actual responsibility and consumer graph decide the disposition.

No arbitrary file/line quotas, forced layers, speculative packages or executable placeholders for future work. Record unimplemented obligations in the existing owner specifications and issues. Dependency additions and patches require actual necessity and frozen versions. A placement exception requires its existing owner, exact paths, consumer evidence, reason and removal/review condition; no blanket ignore, self-exemption or second policy checker.

**Structural and semantic consistency.** Compare equivalent responsibilities horizontally across applications, services and packages, and vertically from the repository tree to each affected authored file. Review actual ownership, cohesion, naming, placement, nesting, internal organization, imports/exports, contracts, generated artifacts, tests, settings, documentation and runtime consumers. Reconcile unjustified variation and orphaned paths; use the applicable native language, framework and formatting conventions. Necessary platform, domain and trust-boundary differences remain distinct; never impose visual symmetry, uniform file counts, arbitrary layers or a second taxonomy. Acceptance requires substantive correctness and complete affected-scope reconciliation, not directory shape or formatting alone.

All authorized remediation follows the single [mandatory removal and clean refoundation law](governance/engineering.md#mandatory-removal-and-clean-refoundation), including complete affected-file disposition, consumer transition, elimination of superseded paths, protected state and recurrence proof. A placement exception cannot override that law.

Use native Git to enumerate tracked and unignored authored paths, and the existing [source snapshot](tools/dev/source-snapshot.mjs) and [source-security owner](tools/security/verify-secrets.mjs) for admitted bytes and exact source identity where required. Use the pinned native compiler, package resolver, builds and full Knip dependency/export/import analysis; use local Graphify for actual relationship analysis when applicable under AGENTS.md. Review cohesion, naming and ownership against the actual source, contracts and consumers, not an arbitrary line count or a second lexical import census. Neither graph membership nor an unused-file finding authorizes deletion alone. A file-existence, naming, boundary or discovery PASS cannot admit an unresolved dependency or broken consumer. Preserve all applicable native and owner-specific checks in the existing CI and acceptance flow without suppressing failures or inventing a competing verifier.

## Executable checks and structural acceptance

| Responsibility | Existing evidence owner |
| --- | --- |
| Workspace, toolchain, Go/SQL/OpenAPI placement | pnpm check:workspace; [workspace tests](tools/dev/verify-workspace.test.mjs); placement owned by [workspace admission](tools/dev/verify-workspace.mjs) |
| App/import/export/renderer boundaries | [application guard](tools/mobile/verify-application-boundaries.mjs); [fixtures](tools/mobile/verify-application-boundaries.test.mjs) |
| Owner contracts and generated parity | pnpm check:contracts; [owner admission and generated projection](tools/dev/generate-openapi-operations.mjs) plus native pinned Redocly spec lint |
| Dependency and source analysis | Native Git path census; [source snapshot](tools/dev/source-snapshot.mjs) and [fixtures](tools/dev/source-snapshot.test.mjs) for exact source admission; pnpm knip:report; native compiler/resolver/build; local Graphify when applicable under AGENTS.md |
| Affected routing and test inclusion | [Nx impact tests](tools/dev/verify-nx-project-graph.test.mjs); pnpm check:test-inclusion and existing test discovery |
| Source integration and Go race tests | [CI](.github/workflows/ci.yml), [security](.github/workflows/security.yml) |
| Local Windows, application build, PostgreSQL integration and restore checks | [Engineering acceptance](governance/engineering.md#exact-candidate-delivery-and-independent-ci) |

Existing guards must cover authored/untracked paths, illegal owners, linked roots and valid/rejected consumers. The current service placement guard admits the three existing service roots; a future authorized owner requires synchronized native admission changes, not a bypass. The application guard admits the named feature tiers and explicit package exports; the structural rules above do not authorize a new generic tier. Use and strengthen the owner guard for a proven gap, never a parallel checker. Placement acceptance covers actual source, winning contracts, consumer cutover and removal of losing paths. Reconcile all five structural views with the actual tracked/unignored source, direct and dynamic dependencies, original owner behavior and runtime effects. For a whole-repository mandate cover every authored responsibility; for a bounded change cover the complete affected foundation and consumers. Follow the [engineering verification methodology](governance/engineering.md#capability-scoped-implementation-acceptance-before-global-cutover), not a second acceptance process. A deterministic rule belongs in its existing native guard when a proven coverage gap warrants a change; semantic cohesion and necessity require substantive review, never a file-count proxy. Evidence for structural defects must identify the actual affected owner, winning path, transferred consumers, removed references and recurrence cases under the engineering law. Runtime, journey, governance cutover and production acceptance are separate under the engineering owner; no scaffold, source location, spec count or structural PASS proves them.
