# Captain public interest (BTH-10)

ARTIFACT_CLASS: DERIVED_SPEC_KIT_REQUIREMENTS

DSH owns guest interest and scoped Operations contact tracking under [Fulfillment](../../governance/fulfillment.md). [Identity](../../governance/identity.md) owns role/session issuance; interest grants neither a role nor standing. Apply the existing [engineering law](../../governance/engineering.md) and [experience owner](../../governance/experience.md).

## Functional requirements and verification

- CAP-INT-01: Show receipt only after DSH confirms submission. Unknown outcome displays an explicit uncertain-result notice for the current form visit and removes submit action; returning to sign-in remains available. Definite validation rejection or rate limiting permits retry with entered facts. Do not persist form inputs, expose receipt lookup or imply Identity admission.
- CAP-INT-02: Authorized Operator navigation to previous candidate-registration page retains filters and performs a fresh DSH read. Changing filters or rechecking session resets pagination; denied read withdraws the list.
- CAP-INT-03: Accept Yemeni phone numbers typed using Arabic-Indic and Eastern Arabic-Indic digits; normalize to the existing DSH wire format, preserve typed value during recovery and enforce current prefix/length constraints.
- CAP-INT-04: Verify actual DSH guest interest and scoped Operations read contracts, strict SDK/native server-rendering and mutation boundaries, rate limiting, privacy, invalid phone, unknown result, pagination, revocation and affected Captain Web and Android, and Operator Web. Use the same form/DSH client and owner-admitted browser origin; prove independent browser visits and no replay after focus, visibility or page lifecycle retirement. Interest is not a standing application, approved Captain role or dispatch authority; [Identity](../../governance/identity.md) and [Fulfillment](../../governance/fulfillment.md) retain their boundaries.

Historical cross-owner obligations and evidence: [immutable prior feature revision](https://github.com/bthwani2-boop/samrim/commit/f0934d9c73acfbef042c818a600d4e4b32ccf0ac). Current cross-owner acceptance belongs to the engineering and journey owners, not this feature.
