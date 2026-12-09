# Implementation plan

Use native Docker Compose Watch, build, config, ps and inspect. Keep the existing PowerShell live-development entry point as the sole session admission/recovery integration; no second watcher or source hashing/build engine. Reuse the existing Compose service configuration, Docker restart policies, Expo/Vite mechanisms and native probes.

## Affected foundation

- `tools/dev/live-development.ps1` and its native-process behavior tests: ownership, configuration eligibility, initial convergence, diagnostics, fallback, recovery, denial.
- `infra/compose.yaml`: Payment Mock build and Watch ownership; no change to database/SMTP data boundaries.
- Existing infrastructure model guard and Payment Mock smoke suite.
- Canonical engineering and infrastructure documentation; environment issue #32 for evidence and remaining work.

## Verification

Run native process behavior tests and Compose configuration validation, then a disposable two-service Compose project for selective rebuild, invalid build retention, recovery on next valid edit, and missed-edit initial convergence. Run Payment Mock Docker smoke against its built image, reconcile only its existing live container, compare unrelated IDs and running platform manifest. Inspect the live Watch session and health before any handoff; avoid destructive interruption of other owners.

Native initial convergence has a pre-watch startup interval. Future-only fallback cannot reconcile missed edits by itself. A successful isolated proof does not certify every live application, real network outage, or protected data transition.
