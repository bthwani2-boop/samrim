# Plan — Customer-owned cart directory

Reuse DSH customercart/cart_directory.go, owner OpenAPI and derived customer-cart-directory client, existing direct DSH cart-directory SDK/transport and account/cart navigation. Actor derives from verified Identity. Use existing database role/schema, read-only bounded snapshot, no-store response and stable keyset; no new table, aggregate, dependency or order writer.

Verify contract/client compatibility, Identity session-family and operation-specific owner-grant admission on Web, verified native bearer admission on Android. Risks: cross-actor disclosure, stale grants, unpublished name leak, invalid cursor, focus/expiry race and false checkout claims. Test denial/readback and current visibility. Preserve source-only rollback and protected state.

Use native pre-edit/affected checks, actual isolated PostgreSQL, Go, direct owner SDK/UI, contracts, uncached type/lint and authenticated Web/Android; assess applicable security risk. Actual order confirmation is a distinct cross-owner increment.
