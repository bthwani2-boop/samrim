# Feature Specification: Captain Purpose-Bound Background Location Tracking

**Feature Branch**: `codex/runtime-acceptance-20261209`
**Created**: 2026-12-09
**Status**: In Progress
**Owner Issue**: `#23` (الموقع الخلفي للكابتن)

## Scope & Privacy Invariants

1. **Purpose-Bound Activation**:
   - Background location updates via `expo-location` `startLocationUpdatesAsync` (`CAPTAIN_MISSION_LOCATION_TASK`) start ONLY on Android/iOS when:
     - Foreground AND background location permissions are explicitly granted.
     - Device location services are enabled.
     - An explicit active Captain mission (`assignmentId`) and verified `actorId` are present.
2. **Automatic Stop on Purpose End**:
   - `stopCaptainMissionLocationTracking` calls `stopLocationUpdatesAsync` immediately when the mission completes, is cancelled, or the Captain signs out.
3. **Foreground Service & Privacy Disclosure**:
   - Configures Android foreground service notification in Arabic disclosing that location is used only during an active delivery mission, and sets `showsBackgroundLocationIndicator: true` on iOS.
4. **Coordinate Validation**:
   - Rejects non-finite or out-of-range WGS84 coordinates (`lat` outside `[-90, 90]`, `lng` outside `[-180, 180]`).
