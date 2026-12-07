# Tasks: Durable funding intent

- [x] T001 - Reconcile owner, journal, sandbox command, admission and test consumers (FR1-FR5).
- [x] T002 - Refound immutable intent, journal matching, native constraints and command; remove superseded signature (FR1, FR2, FR4, FR6).
- [x] T003 - Persist provider intent before inquiry and preserve current actor/role/expiry and receipt boundaries (FR3-FR5).
- [x] T004 - Prove mismatch, denial, pending, timeout, concurrent replay, reversal, ACL and restore at actual owner (FR1-FR6).
- [ ] T005 - Safe live schema reconciliation under applicable authority, exact owned Commit/Push and CI; keep unproven scope open (FR1-FR8).

- [x] T006 - Implement isolated Captain relationship lifecycle and pin exact activation in the original funding intent, using the canonical journal and command boundary (FR7).
- [ ] T007 - Prove relationship lifecycle with actual Identity/DSH, WireMock and PostgreSQL, including restore and posting denial after standing or relationship changes (FR7).
- [ ] T008 - Legal terms, serving activation, real provider and protected schema transition; separate authorization and acceptance (FR5, FR7).
- [x] T009 - Reconcile the existing isolated historical status commands and canonical WLT readback with FR8. Execute the Customer/Captain status, mismatch, current authority, ACL and historical post-termination tests at actual isolated PostgreSQL, including lost receipt recovery, and verify no provider inquiry or new intent/journal/balance effect from the read. Preserve the original ledger and current rights; no serving route or separate status engine.
