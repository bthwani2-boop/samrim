# بثواني — Development workspace

BThwani is under progressive development. [AGENTS.md](AGENTS.md) is the execution entry, [repository structure](REPOSITORY-STRUCTURE.md) owns placement, and [governance](governance/README.md) routes authoritative decisions. Identity, DSH and WLT own business services; Customer, Merchant, Captain and Operator are their presentation hosts. Source presence does not certify runtime, journey or production acceptance.

## Daily development

From Surface (a supported PowerShell 7 release; launcher requires 7.2 or later for native .NET link resolution), use one daily development command:

    pnpm dev

The command maintains SSH API forwards and USB reverse mappings, independently of the Lenovo backend lifecycle. It observes application and Chrome listeners without starting application servers, opening Web tabs or foregrounding Android activities. Start only the required application with its existing native workspace command; reuse a healthy listener rather than launching another Metro. Customer, Merchant and Captain share their respective Metro servers between Web and Android (8081, 8082, 8083); Operator uses 13000. Each executor chooses the platform and tools by engineering need. Use independent Playwright browser contexts and coordinate actual conflicts on the single physical phone.

On Surface, use the existing native Chrome task and persistent development profile described in the [connection owner](infra/README.md#connection-boundaries). The daily launcher and trusted development tools share its local CDP endpoint; no account is stored in Git. Keep the development session running for automatic restoration of the native SSH owner-API forwarding and missing ADB reverse mappings. Select the intended authorized device using `ANDROID_SERIAL` when several are connected. Missing Android, a failed native app or backend unavailability does not require stopping healthy applications. A conflicting listener or reverse mapping is reported, never overwritten. See the [connection owner](infra/README.md#connection-boundaries) for the local integration, recovery, and limitations. Native pnpm, Metro and Vite still own application execution and Fast Refresh; Compose owns backend lifecycle. No AI agent, source mirror, credential change, initial full-stack build or database reset is implicit. During scheduler refoundation, saved backend changes use the explicit [scoped owner update](infra/README.md#schema-aware-native-owner-update). Automatic source convergence remains an open acceptance requirement. Missing provisioned containers, incompatible configuration/schema and failed starts require the owner procedure; coordinate actual backend writers before maintenance, independently of the connection session.

For a required application use `pnpm --dir apps/customer dev` (replace `customer` with `merchant`, `captain`, or `control-panel`) only if its native server is absent. Navigate to its Web origin in the existing Chrome profile or an owned Playwright context. For Android explicitly select the app on the connected device or use the native Expo Android action. Keep the same Metro for both surfaces. Stop only owned resources that no other executor needs; measure actual resource costs rather than assuming a platform is cheaper. Protected data and serving operations remain governed by [engineering law](governance/engineering.md#local-development-data-lifecycle).

## Pinned toolchain and verification

The exact Node release belongs to .node-version; .go-version, package.json and the frozen pnpm lock own their respective pins. If using a local version manager, pass the version from .node-version explicitly instead of adding a second pin file. Check the actual executable and use the existing tasks:

    node -p 'process.execPath + " " + process.version'
    node tools/dev/verify-workspace.mjs --require-exact-toolchain
    pnpm install --frozen-lockfile --ignore-scripts
    pnpm check
    pnpm check:coverage
    pnpm exec nx show projects

`pnpm check` performs structural/static admission, not the full source test suite. Run affected owner tests and use `pnpm check:coverage` for the automatically discovered source suite. `pnpm check:contracts` verifies the three owner contracts with native pinned Redocly spec lint, owner admission and generated operation parity. The focused `check:security` and `check:test-inclusion` commands address their respective owners. Use --offline only for a verified complete frozen installation from the local store. A strict workspace check does not prove a real install, app, database or cache execution.

If the Windows runner prepends its own Node, select the verified pinned installed executable for that process only; for example, when the official pin is installed under Program Files:

    $env:Path = 'C:\Program Files\nodejs;' + $env:Path

Do not change global PATH, provider executables or runtime pins to conceal a mismatch. The [donor toolchain inventory](https://github.com/bthwani2-boop/samrim/blob/1a50fce55cc0eacca61152ac86b5621f344c92db/docs/reference/TOOLCHAIN-SOURCE-VERSIONS.md) records history, not current pins.

## Native Git checks

Use Git's original hook interface with the two tracked entrypoints in tools/dev/git-hooks. On each authorized checkout, inspect the effective hook path and preserve any existing hooks before activating these native checks:

    git config --local core.hooksPath tools/dev/git-hooks
    git hook run pre-commit
    node --test tools/dev/git-hooks.test.mjs

Pre-commit checks the actual commit index, including Git's alternate index for path-specific commits, and uses Git write-tree plus the existing security guard to scan immutable candidate bytes. Pre-push checks every distinct outgoing tree and each unique immutable blob once, and applies Git's native diff check to every outgoing commit. For a new branch, it uses the actual push destination's existing branch tips to identify unpublished history and also scans the new tip tree. It accepts authorized branch creation and fast-forwards. Ref deletion, history rewriting and other ref types require separate validation. Neither hook requires a globally clean checkout. The [delivery and acceptance law](governance/engineering.md#exact-candidate-delivery-and-independent-ci) governs publication and acceptance. A clone does not inherit local Git configuration. Keep native checks active during delivery.

## Applications and design

The [repository structure](REPOSITORY-STRUCTURE.md) owns renderer and application placement. The design system owns brand/semantic colors; Expo uses Expo UI + React Native via `@bthwani/expo-experience`, and Operator uses React + Vite + React Router + semantic HTML/CSS. Customer/Merchant/Captain share their native Android/iOS application source with Expo Web. All three use native Expo single-page output (CSR), with Arabic documents in their native public/index.html templates and route-owned client titles. Customer public discovery and storefronts read DSH directly; the single public shell refuses search indexing until a separate release decision establishes a need and an admitted indexing contract. Captain Web remains development-only and protected Captain admission remains native until browser-session integration is verified. Operator uses Vite Web CSR with strict CSP and host security headers. Expo packages preserve their registered CommonJS semantics. Expo localization and Web document boundaries own Arabic RTL.

    pnpm check:design
    pnpm check:apps:source
    pnpm check:lint
    pnpm --dir apps/customer exec expo export --platform web
    pnpm --dir apps/merchant exec expo export --platform web
    node tools/mobile/verify-expo-web-http.mjs
    pnpm --dir apps/captain exec expo export --platform web
    node tools/mobile/verify-expo-web-http.mjs --app captain
    pnpm --dir apps/control-panel build
    node tools/dev/verify-operator-http.mjs

For all three Expo applications the SPA artifact contains one public shell, not server or API code. An eventual admitted static host must serve the shell for document GET/HEAD deep links, serve emitted assets directly, and reject application API paths and unsafe methods without forwarding them. Native Expo Router applies the existing navigation redirects in the client. Owner services, never the presentation host, enforce authorization and mutations. This describes the required hosting contract; it does not authorize deployment.

The explicit Captain export check is isolated development artifact evidence only, not authorization for a Captain Web release. These commands prove only their actual build/loopback scope, not browser navigation, native binaries or owner journeys. Test affected Chrome and Android surfaces directly. Use the actual registered manifests and app identity verifier. Registered identities, EAS configuration and signing are governed by [platform](governance/platform.md) and [engineering](governance/engineering.md). The [donor manifest inventory](https://github.com/bthwani2-boop/samrim/blob/1a50fce55cc0eacca61152ac86b5621f344c92db/docs/reference/MOBILE-FOUNDATION-SOURCE-MANIFESTS.json) is historical provenance.

Run `pnpm --dir apps/control-panel dev` on Surface and open `http://localhost:13000`. The loopback IP at the same port redirects to the canonical `localhost` origin for Passkey. Sign-in requires a separately admitted Identity runtime and an enrolled Operator credential under [Identity law](governance/identity.md).

### Application owner endpoints

Supply configuration at the Expo application root (shell or local environment file). [Expo environment-variable resolution](https://docs.expo.dev/guides/environment-variables/) inlines statically named `process.env.EXPO_PUBLIC_*` references into the client bundle; use a full reload to verify changed values. Public values must never contain secrets, credentials, bearer tokens or personal data.

The application-local configuration is consumed from [Customer](apps/customer/src/features/access/owner-configuration.ts), [Merchant](apps/merchant/src/features/access/owner-configuration.ts) and [Captain](apps/captain/src/features/access/owner-configuration.ts). The original service clients own endpoint and operation admission.

| Configuration | Responsibility |
| --- | --- |
| `EXPO_PUBLIC_DSH_API_URL` | Customer native public discovery, Store and city reads. Not a private operation or credential destination. Web uses the DSH browser origin below. |
| `EXPO_PUBLIC_DSH_CITY_ID` | Customer initial discovery city; defaults to `sanaa` when absent. Not an authoritative serviceability or availability decision. |
| `EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN` | Explicit isolated Identity endpoint for native sessions in Customer, Merchant and Captain. |
| `EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN` | Explicit isolated DSH endpoint for admitted Customer, Merchant and Captain operations. |
| `EXPO_PUBLIC_BTHWANI_ISOLATED_WLT_ORIGIN` | Explicit isolated WLT endpoint for admitted native financial reads and Merchant consent over the approved Android connection. WLT retains operation-specific authorization. |
| `EXPO_PUBLIC_BTHWANI_CUSTOMER_WEB_ORIGIN` | Customer Web storefront destination for sharing links, not an API endpoint. Customer Web can use its own origin when absent; native and Merchant sharing require an explicit destination. |

An endpoint is an origin, not a path or embedded credential. The [direct browser owner topology](infra/README.md#direct-browser-owner-topology) defines the role-specific Web origins and the owner admission configuration. The Expo browser SDKs use their explicit `EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN`, `EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN` and `EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN` when supplied, otherwise the documented direct development owner origins. The assigned local Android USB listeners are documented in [native development infrastructure](infra/README.md). Transport reachability does not grant an actor role or operation. Do not introduce endpoint aliases, fallback to a public origin for a private request or repoint credentials across trust domains. Missing or invalid required configuration remains explicitly unavailable.

Web host credential boundaries are transitional debt under [direct owner access](governance/architecture.md#cross-owner-consistency-and-boundaries). Public Expo configuration neither replaces HttpOnly session protection nor authorizes a browser to use native bearer credentials. Preserve protections until the owner-native transition and affected consumers are proven.

Docker's SSH context and Lenovo's loopback listeners alone do not establish application access from Surface or Android. Verify the effective origin, transport, TLS/firewall policy and actual owner requests. No production activation or retained session migration is implied.

Expo configuration obtains mobile keys from explicitly provided variables or the authorized BTHWANI_SECRETS_ROOT\env\mobile.env source. Use BTHWANI_ENFORCE_NATIVE_KEYS=1 for a separately authorized native build. Do not infer donor secrets or initiate signing, EAS or release effects without authorization.

## Native Spec Kit and applicable Graphify

Follow [AGENTS.md](AGENTS.md#6-mandatory-evidence-and-acceptance) for authoritative tool applicability, managed assets and evidence. For an applicable Spec Kit task, use the native CLI directly:

    specify version
    specify check

Use relevant existing specifications under specs/. For an authorized existing feature, resolve its paths through the native script without persisting feature selection or changing branches:

    $env:SPECIFY_FEATURE_DIRECTORY = 'specs/<actual-feature>'
    $env:SPECIFY_FEATURE_NO_PERSIST = '1'
    & .\.specify\scripts\powershell\check-prerequisites.ps1 -PathsOnly -Json
    Remove-Item Env:\SPECIFY_FEATURE_DIRECTORY, Env:\SPECIFY_FEATURE_NO_PERSIST

Use native setup-plan.ps1 and setup-tasks.ps1 only where derived artifacts are needed. Do not initialize, create a branch or dispatch another agent without applicable authority. Preserve authorized public-safe project specifications in Git; exclude generated workflow state and secrets, not the whole specs/ directory. CLI readiness and path resolution do not establish SDD completion.

For applicable local relationship analysis, follow the [Graphify lifecycle](AGENTS.md#6-mandatory-evidence-and-acceptance). On Surface, update the single native local index (default `sync`) when useful:

    node tools/dev/graphify-local.mjs

Graphify owns incremental updates and its native OS writer lock. Explore the diagnostic graph without rebuilding or scanning source, preserving native output and exit codes:

    node tools/dev/graphify-local.mjs query "task-relevant source and consumers" --budget 4000
    node tools/dev/graphify-local.mjs affected "symbol"
    node tools/dev/graphify-local.mjs cycles

When current graph evidence is actually needed, run one fresh native code-only extraction, exact path-membership check and task-relevant query in disposable output:

    node tools/dev/graphify-local.mjs prove tools/dev/graphify-local.mjs tools/dev/source-snapshot.mjs -- query "captureSourceSnapshot" --budget 4000

The proof reports source and engine identity and graph digest, without touching the diagnostic index. Inspect actual query relationships and direct owner source; file membership alone is not relationship proof. No custom lock, publication stamp, staged index or CI integration.

For changes to this local adapter or its affected inputs, run its actual native integration tests directly on the authorized checkout, outside CI:

    node --test tools/dev/graphify-local.test.mjs

Shared source-admission tests remain with the native source-snapshot owner. See the [reference catalog](docs/reference/engineering-references.md) for official sources and the [documentation index](docs/README.md) for history.

## Nx, dependencies and CI

Nx and pnpm own the workspace graph. Use real comparison commits for affected checks and --skip-nx-cache for evidence. The typecheck and design inputs include runtime pins and the lock. Nx uses the native local task runner and local cache; workspace telemetry and Nx Cloud connections are disabled. Development uses native Nx affected checks locally or on demand; full CI uses the original pnpm and owner checks independently. Do not cache sensitive output or introduce remote caching, telemetry or paid runners without a demonstrated need and applicable authorization.

The [CI workflow](.github/workflows/ci.yml) runs only exact-source, workspace and secret validation automatically on pushes to `codex/**`, without installing project dependencies. Actionlint runs on workflow/action/config changes or when the push comparison is unavailable, and on manual/full acceptance runs. Manual CI defaults to `affected`: native Nx typechecks/tests and application source guards compare the exact candidate with its merge base against `origin/main`, or a supplied full ancestor `comparison_base` SHA backed by prior evidence. Shared source suites outside Nx run when their shared inputs change, or independently with `shared-tests`; use the existing native source-test inventory, never a second graph. Changes inside projects may also require directly affected shared tests locally. A green diagnostic is not comprehensive acceptance. Full CI runs on `main`, integration PRs and manual `full`; it retains all native tests, Go Race, real isolated PostgreSQL, security and measured coverage. CodeQL runs on PRs and main, manually on admitted refs and on its schedule, not automatically on every development push. Sonar remains mandatory for trusted PRs and full main CI, consuming same-run coverage; standalone development full CI explicitly omits unsupported branch analysis. Only PRs publish the protected `fast-guard` and `SonarQube Cloud Quality Gate` contexts. PRs are not required for development checks or manual full/scoped runs. See the [engineering law](governance/engineering.md#testability-observability-and-release-proof).

Go Race is remote-only under the engineering law. Use the existing CI workflow's `check` choice for `affected` (default), `shared-tests`, `full`, `validation`, `quality`, `typescript-tests`, `backend`, `race-all`, `race-identity`, `race-dsh`, `race-wlt` or `security`; for example, `gh workflow run ci.yml --ref <development-branch> -f check=race-dsh` after manual dispatch is available. `backend` retains real cross-owner PostgreSQL and same-candidate Go evidence; use existing `race-identity`, `race-dsh`, or `race-wlt` for isolated owner source verification, not as a replacement for cross-owner integration. Scoped checks are diagnostic, not full CI acceptance; no local race instrumentation.

For changes to Windows tooling or behavior, run the Windows suite in a supported PowerShell 7 release (at least 7.2) with the pinned toolchain and locked dependencies on Surface.

    node tools/dev/run-coverage.mjs --windows-platform
