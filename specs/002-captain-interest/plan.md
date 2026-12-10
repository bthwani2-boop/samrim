# Plan — Captain public interest

Apply [spec.md](spec.md) and the [execution entry](../../AGENTS.md).

- CAP-INT-01/03: [Captain interest screen](../../apps/captain/src/features/join/captain-interest-screen.tsx) and its visit-scoped form consume the [DSH contract](../../services/dsh/contracts/openapi/paths/captain-interest.yaml) and [SDK](../../services/dsh/clients/captain-interest.ts). Preserve a single receipt state per visit, distinguish definite rejection and uncertain outcomes, normalize Arabic digit ranges before owner validation.
- CAP-INT-02/04: [Operator workspace](../../apps/control-panel/src/features/captains/captain-interest-workspace.tsx) and [native Operator page](../../apps/control-panel/app/(workspace)/captains/registrations/page.tsx) use authorized DSH reads directly on the server and the native actor-bound mutation action. Retain filters during cursor navigation, reset on filter/session changes, read afresh and withdraw denied data; no application HTTP relay.
- Verify the affected DSH, SDK, application and actual Web/Android behavior using the existing owner checks and engineering requirements. Keep actual outstanding work at its existing owner.
