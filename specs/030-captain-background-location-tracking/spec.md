# Feature Specification: Captain Purpose-Bound Mission Location

**Created**: 2026-12-09 | **Status**: In Progress | **Owner Issue**: [#23](https://github.com/bthwani2-boop/bthwani-work-tracking/issues/23)

## Authority and scope

[DSH fulfillment](../../governance/fulfillment.md#location-opportunity-maps-and-device-behavior) and [Safety](../../governance/safety.md#location-consent-and-current-mission-least-privilege) own mission location meaning, access, privacy and retention. Device readiness and active dispatch remain distinct. This feature creates no new owner, position history, location feed or permission authority.

## US1 — Retire the unadmitted local collector (P0)

The earlier app-only collector has no DSH mission-fix destination and can start on assignment without explicit mission consent. It cannot fulfill the governing purpose. Remove its start/sample/storage machinery and all lifecycle consumers; no replacement local collector. Preserve actual foreground permission readiness and dispatch. A previous Expo Location registration must not be ignored on upgrade: use the exact retired task identity and original SDK retirement/readback, with no task redefinition, sample access, permission request or broader native task deletion.

**Independent acceptance:** new source has no local mission collector or tracking-success state. Registration absence, successful exact stop, still-registered response, unknown read/stop effect, concurrent observations and subsequent retry are covered at the native port. On the actual affected platform verify startup/resume/background-launch retirement and no unrelated task loss; prove the UI does not imply sharing, including when retirement is unconfirmed. Never treat adapter tests or a denied background permission as proof of native retirement.

## US2 — Deliver the authorized latest active-mission fix (P0)

An eligible assigned Captain explicitly opts in for that current mission. Foreground/background permissions, visible purpose, Android notification/iOS indicator and actual current Identity/DSH authorization are separate requirements. Recheck current actor, assignment ownership/state, scope and mode before each accepted latest-only fix. Accept only valid WGS84, fresh, accurate and ordered samples according to canonical bounded DSH policy; no cached/fabricated movement. DSH owns the durable latest fix and authorized Operations read for the exact Order; deny Customer, Merchant, other Captains, unrelated Operations, public, opportunity-map and notification consumers. Stop on purpose end, revocation, logout, invalid/unknown mission or permission loss; physically purge as the owner requires. Explicit stale/lost and unknown-effect handling; recover only from current verified facts. Prove the real owner contract, PostgreSQL persistence/retention and negative isolation plus Android device lock, process restart, permission change, interruption and actual affected consumer journeys. iOS claims require actual iOS evidence. No activation before this prerequisite closure.

DSH presence and privacy-safe aggregate opportunity are separate owner outcomes under the same governing section, not aliases of a mission fix.
