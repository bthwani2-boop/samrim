-- Fresh DSH baseline: immutable pre-quote purchase intent identity.
-- No Order, price hold, inventory reservation or WLT allocation is implied.
CREATE TABLE __SCHEMA__.checkout_intents (
    checkout_id text PRIMARY KEY CHECK (checkout_id ~ '^checkout-[a-f0-9]{32}$'),
    operation_id text NOT NULL CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    actor_id text NOT NULL,
    store_id text NOT NULL,
    cart_version bigint NOT NULL CHECK (cart_version BETWEEN 1 AND 9007199254740991),
    sales_channel text NOT NULL CHECK (sales_channel IN ('DIRECT','MARKETPLACE')),
    recipient_purpose text NOT NULL CHECK (recipient_purpose IN ('SELF','OTHER')),
    fulfillment_mode text NOT NULL CHECK (fulfillment_mode IN ('BTHWANI_CAPTAIN','PARTNER_CAPTAIN','CUSTOMER_PICKUP')),
    request_hash bytea NOT NULL CHECK (octet_length(request_hash)=32),
    recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
    UNIQUE (actor_id,operation_id),
    FOREIGN KEY (actor_id,store_id) REFERENCES __SCHEMA__.customer_carts(actor_id,store_id)
);

CREATE TRIGGER checkout_intent_immutable BEFORE UPDATE OR DELETE ON __SCHEMA__.checkout_intents
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER checkout_intent_no_truncate BEFORE TRUNCATE ON __SCHEMA__.checkout_intents
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
