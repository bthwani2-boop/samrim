# Implementation plan — Accessible mobile appearance selection

Derived from [spec.md](spec.md) and [experience governance](../../governance/experience.md). Follow the [execution and evidence contract](../../AGENTS.md#6-mandatory-evidence-and-acceptance) for applicable native tools.

## Owner and consumers

The shared renderer component at packages/expo-experience/src/appearance-preferences.tsx consumes the existing useMobileAppearance controller. Customer account, Merchant workspace and Captain account use its public export. The app-scoped controller owns restoration, optimistic and confirmed preference, and pending/failure state across consumer remounts; the renderer uses its live selection admission rather than a second save lifecycle. Do not recreate per-app radio controls, storage writers or themes. Keep actual authorization and renderer boundaries unchanged.

## Implementation and verification

1. Reconcile the shared control, all three consumers, controller/persistence tests and the actual pinned React Native Web mapping. Preserve Arabic accessible names, native checked/disabled state and semantic theme tokens.
2. Verify keyboard arrows, roving tab stop, selected state, restore/pending/failure/retry, focus restoration and race handling. Preserve writer serialization and reject duplicate/stale UI dispatch, including navigation during pending storage. Apply whole-foundation disposition for reproduced defects.
3. Use existing packages/expo-experience/src/radio-group.test.mjs and appearance-controller.test.mjs, affected app reachability tests and uncached type/lint checks. Check actual Chrome keyboard and reload and authorized Android accessibility and persistence independently.
4. Verify exact source, Git delivery and mandatory CI according to [AGENTS.md](../../AGENTS.md). Missing evidence remains open in the authorized work source; no second tracking register or inferred journey acceptance.
