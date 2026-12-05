# Plan — Identity verified sessions, role admission and Operator access

ARTIFACT_CLASS: DERIVED_SPEC_KIT_PLAN
CAPABILITY_ID: IDENTITY_ACTIVATION_SESSIONS

Use [spec.md](spec.md) for the feature criteria and [AGENTS.md](../../AGENTS.md), [Identity governance](../../governance/identity.md), [engineering law](../../governance/engineering.md), [safety](../../governance/safety.md), and [repository structure](../../REPOSITORY-STRUCTURE.md) for owner and execution decisions. These documents confer no additional permission. Apply the native Spec Kit phases that fit the affected scope; do not create a new branch or work source.

## Canonical implementation boundaries

| Responsibility | Existing owner source and consumers |
| --- | --- |
| Session read/logout and permission read | [Identity session domain](../../services/identity/backend/internal/session/), current-session and internal-administration OpenAPI paths; [public Identity client](../../services/identity/clients/); DSH verified session and explicit scope consumers. |
| Phone and eligible role admission/re-entry | Identity phone, Merchant and Captain owner files in the session domain, owner contract/client; DSH standing and Store grants remain independent. |
| Persistent families | Identity persistent session owner, session OpenAPI and client; direct owner browser credentials and Android session/persistence consumers. Existing app-issued Web cookies are transition inputs, not the new authority. |
| Operator credentials and grants | Identity bootstrap, authentication, recovery and permission-management owners; Control Panel direct owner client/presentation. Separate owner permission checks at every DSH/WLT effect. |
| Direct browser transition | Identity session owner and original public SDK/OpenAPI; DSH and WLT own admission and effect authorization at their direct interfaces. Infrastructure owns actual origin/TLS routing. Migrate anonymous challenge separately from protected session/credential operations; do not cut consumers over until the corresponding owner runtime and security proof are available. Remove replaced app route/source/references under AC-16. |
| Data | [Identity ordered fresh baseline](../../services/identity/database/schema/): 00_identity.sql, 10_verification.sql, 20_sessions.sql, 30_operator_permissions.sql, 40_operator_passkeys.sql. No separate migration history for experimental fresh installs. |

The [Identity owner guide](../../services/identity/README.md) routes the actual isolated runtime configuration, capabilities and contract. The [OpenAPI entrypoint](../../services/identity/contracts/openapi/identity.openapi.yaml) references its canonical paths and generated clients. Do not duplicate this inventory in another executable contract. Retired experimental SQL remains historical Git evidence only; preserve actual applied history and use the separately authorized retained-data epoch rather than replaying the fresh baseline. [Infrastructure](../../infra/README.md) owns the Compose/runtime lifecycle and isolated trust material.

For phone login, transact the verified proof and final browser family together where Identity holds all decision inputs. Captain still requires DSH to verify a current Customer credential outside the Identity transaction. After the response, revalidate the source in Identity and retire it in the same commit as the new Captain family and prior Captain session retirement. A future replacement of the DSH authorization contract must preserve its current actor and standing proof.

For protected browser calls, keep Identity refresh scoped to Identity. Evaluate destination-bound access before moving DSH and WLT callers, using exact owner origins and host boundaries. Prove effective browser cookie isolation and owner authorization at each destination. Preserve the current Operator RP ID and enrolled credentials under the existing WebAuthn policy. The protected application routes remain transition consumers until those boundaries support their owner-backed rights.

The direct DSH grant is bound to the observed Identity family, exact role, destination and operation. Its sealed receipt expires within 30 seconds and is invalidated by access rotation or revocation. The Customer cart directory, detail, estimate, replacement and checkout-intent operations and Captain standing read use the same grant authority. Each DSH route selects its own operation independently; the grant is not a native bearer. The SDK keeps the grant in memory and checks the original family before exposing the response. The isolated Identity process holds the sealing key; restart invalidates outstanding grants and multi-instance admission requires a shared verification strategy.

The remaining Customer and Captain protected operations, browser application and financial rights require their own direct-owner contract and runtime proof. Do not infer full transition or remove a still-used application route.

## Implementation and evidence route

1. Establish live authority, exact repository/source and actual affected writer/consumers, applicable versioned engineering references, owner contract, schema, data and runtime. Apply [tool applicability and evidence](../../AGENTS.md#6-mandatory-evidence-and-acceptance) for native SDD and source relationship analysis. Inspect actual source and unsupported formats directly. Evaluate all affected files/units under DELETE / REFOUND / KEEP before any remediation.
2. Prove the relevant trigger at the actual owner, retain positive rights/behavior and rejection, and use the canonical Go/SQL/HTTP transaction boundary; never introduce another Identity engine, new actor identity or client-driven grant. Use current owner API/SDK operations and existing consumers, including late response and cross-account/Store isolation. Separate command outcomes from display state.
3. Verify owner tests (positive, malformed, negative, replay, races, denial and durable readback); use pinned Go, native contract/client checks and isolated PostgreSQL. For changes in protected factors, sessions, grants, recovery or schema, document the executor adversarial security assessment and test actual authorization and recovery; do not substitute optional reviewer staffing for mandatory evidence.
4. Verify actual scoped Web/Android behavior, current admitted synthetic runtime identity and separate owner SQL readback where affected. Neither synthetic OTP nor cryptographic fixtures establish production or protected real identity. Protected Root enrollment, retained-data upgrade, permission/credential changes and service activation keep their specific authorization.
5. Deliver each complete tested owned foundation immediately under AGENTS.md. Verify exact published source and applicable CI. Reconcile evidence at the existing authorized issue and owner, with remaining criteria open. No duplicate progress register, peer delivery reservation or global prerequisite for independent safe work.

## Proof sources (select affected cases)

- Native Go unit/negative checks and existing real PostgreSQL/HTTP tests in the [session domain](../../services/identity/backend/internal/session/): current session readback, scoped logout/race, role admission and expiry, persistent families, phone TLS/verification, Captain standing, Operator bootstrap and signed WebAuthn, permission management, recovery refusal and credential bounds. A named test file is not a claim that every criterion already ran or passed.
- [Isolated owner integration](../../tests/infra/verify-owner-postgres-ci.sh) and [fresh baseline/restore proof](../../tests/infra/verify-isolated-postgres.ps1) provide distinct owner database evidence. Do not point fixtures at retained data or manufacture a successful result through manual SQL.
- Native OpenAPI/SDK parity, affected source and regression checks, exact candidate CI/security results, owner-backed integration, browser and actual device checks. Use [tasks.md](tasks.md) to select verification scope. Read actual test and runtime evidence, not a historical SHA or a healthy container.

Historical phase plans, migrations and delivery records are preserved at the [prior immutable feature tree](https://github.com/bthwani2-boop/samrim/tree/e7c7513c385650e79adaecbb486090902620c5ed/specs/004-identity-session-verification). Use them for provenance and unresolved obligations, not present commands, gates or acceptance. This derived plan does not certify a completed implementation, operational transition, original-Owner continuity, full journey or production.
