# Implementation Plan: Captain Background Location Tracking

1. `apps/captain/src/features/location/background-location-tracking.ts`:
   - `CAPTAIN_MISSION_LOCATION_TASK`
   - `startCaptainMissionLocationTracking` (invoking `startLocationUpdatesAsync`)
   - `stopCaptainMissionLocationTracking` (invoking `stopLocationUpdatesAsync`)
   - `registerCaptainMissionLocationTask` (invoking `TaskManager.defineTask` with WGS84 validation)
2. `apps/captain/src/features/location/background-location-tracking.test.mjs`:
   - Proves Web refusal, missing foreground/background consent refusal, disabled services refusal, invalid mission refusal, idempotent start, stop-on-end, and coordinate validation.
