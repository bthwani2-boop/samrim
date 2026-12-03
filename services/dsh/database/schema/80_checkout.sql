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
    UNIQUE (actor_id,store_id,operation_id),
    FOREIGN KEY (actor_id,store_id) REFERENCES __SCHEMA__.customer_carts(actor_id,store_id)
);

CREATE TRIGGER checkout_intent_immutable BEFORE UPDATE OR DELETE ON __SCHEMA__.checkout_intents
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER checkout_intent_no_truncate BEFORE TRUNCATE ON __SCHEMA__.checkout_intents
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();


-- Multi-Store composition is only a parent of existing single-Store intents.
-- Membership is frozen; it never implies a quote, payment or Order.
CREATE TABLE __SCHEMA__.checkout_compositions (
    parent_checkout_id text PRIMARY KEY CHECK (parent_checkout_id ~ '^multi-checkout-[a-f0-9]{32}$'),
    actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(actor_id)),
    operation_id text NOT NULL CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    child_count integer NOT NULL CHECK (child_count BETWEEN 2 AND 20),
    recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
    UNIQUE (actor_id,operation_id),
    UNIQUE (parent_checkout_id,actor_id,child_count)
);

CREATE TABLE __SCHEMA__.checkout_composition_children (
    parent_checkout_id text NOT NULL,
    actor_id text NOT NULL,
    child_count integer NOT NULL,
    position integer NOT NULL CHECK (position BETWEEN 1 AND child_count),
    store_id text NOT NULL,
    child_operation_id text NOT NULL,
    PRIMARY KEY (parent_checkout_id,store_id),
    UNIQUE (parent_checkout_id,position),
    UNIQUE (actor_id,child_operation_id),
    FOREIGN KEY (parent_checkout_id,actor_id,child_count)
        REFERENCES __SCHEMA__.checkout_compositions(parent_checkout_id,actor_id,child_count),
    FOREIGN KEY (actor_id,store_id,child_operation_id)
        REFERENCES __SCHEMA__.checkout_intents(actor_id,store_id,operation_id)
);

-- At commit every position must exist. Unique positions and immutable rows
-- then prevent later addition, replacement, removal or cross-Store membership.
CREATE FUNCTION __SCHEMA__.require_complete_checkout_composition() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF (SELECT count(*) FROM __SCHEMA__.checkout_composition_children
        WHERE parent_checkout_id=NEW.parent_checkout_id) <> NEW.child_count THEN
        RAISE EXCEPTION 'incomplete checkout composition' USING ERRCODE='23514';
    END IF;
    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER checkout_composition_complete
AFTER INSERT ON __SCHEMA__.checkout_compositions DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.require_complete_checkout_composition();

CREATE TRIGGER checkout_composition_immutable BEFORE UPDATE OR DELETE ON __SCHEMA__.checkout_compositions
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER checkout_composition_no_truncate BEFORE TRUNCATE ON __SCHEMA__.checkout_compositions
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER checkout_composition_child_immutable BEFORE UPDATE OR DELETE ON __SCHEMA__.checkout_composition_children
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER checkout_composition_child_no_truncate BEFORE TRUNCATE ON __SCHEMA__.checkout_composition_children
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
