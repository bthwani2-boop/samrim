-- Fresh, disposable DSH schema. Owner: products, variants, offers, editable draft commands.
-- __SCHEMA__ requires a validated isolated test schema; never overlay retained data.
CREATE TABLE __SCHEMA__.products (
    id text PRIMARY KEY,
    store_id text REFERENCES __SCHEMA__.stores(id),
    shared_vertical_id text REFERENCES __SCHEMA__.verticals(id),
    scope text GENERATED ALWAYS AS (CASE WHEN store_id IS NULL THEN 'SHARED' ELSE 'STORE_SCOPED' END) STORED,
    scope_id text GENERATED ALWAYS AS (coalesce(store_id,shared_vertical_id)) STORED,
    name text NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 160),
    active boolean NOT NULL DEFAULT false,
    CHECK ((store_id IS NULL) <> (shared_vertical_id IS NULL)),
    UNIQUE (id,scope,scope_id)
);
CREATE INDEX idx_shared_product_vertical ON __SCHEMA__.products(shared_vertical_id,id COLLATE "C") WHERE shared_vertical_id IS NOT NULL;
CREATE TABLE __SCHEMA__.variants (
    id text PRIMARY KEY,
    product_id text NOT NULL REFERENCES __SCHEMA__.products(id),
    sellable boolean NOT NULL DEFAULT false,
    required_attributes_valid boolean NOT NULL DEFAULT false,
    UNIQUE (id,product_id)
);
CREATE TABLE __SCHEMA__.offers (
    id text PRIMARY KEY,
    store_id text NOT NULL,
    product_id text NOT NULL,
    variant_id text NOT NULL,
    product_scope text NOT NULL DEFAULT 'STORE_SCOPED',
    shared_vertical_id text,
    product_scope_id text GENERATED ALWAYS AS (coalesce(shared_vertical_id,store_id)) STORED,
    published boolean NOT NULL DEFAULT false,
    available boolean NOT NULL DEFAULT false,
    price_yer bigint NOT NULL CHECK (price_yer >= 0),
    stock_units integer NOT NULL CHECK (stock_units >= 0),
    draft_version bigint NOT NULL DEFAULT 1 CHECK (draft_version BETWEEN 1 AND 9007199254740991),
    CHECK ((product_scope='STORE_SCOPED' AND shared_vertical_id IS NULL)
        OR (product_scope='SHARED' AND shared_vertical_id IS NOT NULL)),
    FOREIGN KEY (product_id,product_scope,product_scope_id) REFERENCES __SCHEMA__.products(id,scope,scope_id),
    FOREIGN KEY (store_id,shared_vertical_id) REFERENCES __SCHEMA__.stores(id,vertical_id),
    FOREIGN KEY (variant_id,product_id) REFERENCES __SCHEMA__.variants(id,product_id),
    CONSTRAINT offers_store_variant_unique UNIQUE (store_id,variant_id)
);
CREATE INDEX idx_public_offers ON __SCHEMA__.offers(store_id,id) WHERE published AND available;

CREATE UNIQUE INDEX customer_cart_offer_store_reference
    ON __SCHEMA__.offers(id, store_id);

-- Customer discovery and cart use this decision from their own transactions.
-- Keep ineligible rows so an existing cart can still show and remove them.
CREATE VIEW __SCHEMA__.customer_offer_states WITH (security_invoker=true) AS
SELECT o.id,o.store_id,p.name,o.product_id,o.product_scope,o.variant_id,o.price_yer,o.stock_units,
    o.draft_version,o.published,o.available,p.active AS product_active,v.sellable AS variant_sellable,
    v.required_attributes_valid,s.name AS store_name,s.city_id,s.vertical_id,s.relation,
    readiness.offer_eligible,(readiness.offer_eligible AND s.published AND c.active AND sv.active) AS eligible
FROM __SCHEMA__.offers o
JOIN __SCHEMA__.products p ON p.id=o.product_id
JOIN __SCHEMA__.variants v ON v.id=o.variant_id AND v.product_id=o.product_id
JOIN __SCHEMA__.stores s ON s.id=o.store_id
JOIN __SCHEMA__.service_cities c ON c.id=s.city_id
JOIN __SCHEMA__.verticals sv ON sv.id=s.vertical_id
CROSS JOIN LATERAL (
    SELECT (p.active AND v.sellable AND v.required_attributes_valid AND o.published
        AND o.available AND o.price_yer > 0 AND o.stock_units > 0) AS offer_eligible
) readiness;


CREATE TABLE __SCHEMA__.catalog_draft_commands (
    actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(actor_id)),
    operation_id text NOT NULL CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
    store_id text NOT NULL REFERENCES __SCHEMA__.stores(id) ON DELETE RESTRICT,
    offer_id text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (actor_id,operation_id),
    UNIQUE (actor_id,operation_id,store_id,offer_id),
    CONSTRAINT catalog_draft_offer_store_fk FOREIGN KEY (offer_id,store_id) REFERENCES __SCHEMA__.offers(id,store_id) ON DELETE RESTRICT
);
CREATE FUNCTION __SCHEMA__.reject_catalog_draft_command_rewrite()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'DSH catalog draft commands are immutable';
END
$$;
CREATE TRIGGER trg_catalog_draft_commands_immutable
BEFORE UPDATE OR DELETE ON __SCHEMA__.catalog_draft_commands
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_catalog_draft_command_rewrite();

CREATE TABLE __SCHEMA__.catalog_shared_product_commands (
    actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(actor_id)),
    operation_id text NOT NULL CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
    vertical_id text NOT NULL,
    product_id text NOT NULL UNIQUE,
    product_scope text GENERATED ALWAYS AS ('SHARED'::text) STORED,
    variant_id text NOT NULL,
    name text NOT NULL CHECK (__SCHEMA__.valid_store_profile_text(name,1,160)),
    reason text NOT NULL CHECK (__SCHEMA__.valid_store_profile_text(reason,1,500)),
    created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
    PRIMARY KEY (actor_id,operation_id),
    FOREIGN KEY (product_id,product_scope,vertical_id) REFERENCES __SCHEMA__.products(id,scope,scope_id),
    FOREIGN KEY (variant_id,product_id) REFERENCES __SCHEMA__.variants(id,product_id)
);
CREATE TRIGGER trg_catalog_shared_product_command_immutable
BEFORE UPDATE OR DELETE ON __SCHEMA__.catalog_shared_product_commands
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_catalog_draft_command_rewrite();

CREATE TABLE __SCHEMA__.catalog_draft_edit_commands (
    actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(actor_id)),
    operation_id text NOT NULL CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
    store_id text NOT NULL REFERENCES __SCHEMA__.stores(id) ON DELETE RESTRICT,
    offer_id text NOT NULL,
    expected_version bigint NOT NULL CHECK (expected_version BETWEEN 1 AND 9007199254740990),
    result_version bigint NOT NULL CHECK (result_version BETWEEN 2 AND 9007199254740991 AND result_version = expected_version + 1),
    old_name text NOT NULL CHECK (char_length(trim(old_name)) BETWEEN 1 AND 160),
    old_price_yer bigint NOT NULL CHECK (old_price_yer >= 0),
    old_stock_units integer NOT NULL CHECK (old_stock_units >= 0),
    result_name text NOT NULL CHECK (char_length(trim(result_name)) BETWEEN 1 AND 160),
    result_price_yer bigint NOT NULL CHECK (result_price_yer > 0),
    result_stock_units integer NOT NULL CHECK (result_stock_units >= 0),
    committed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (actor_id,operation_id),
    UNIQUE (offer_id,result_version),
    UNIQUE (actor_id,store_id,offer_id,result_version),
    FOREIGN KEY (offer_id,store_id) REFERENCES __SCHEMA__.offers(id,store_id) ON DELETE RESTRICT
);
CREATE FUNCTION __SCHEMA__.reject_catalog_draft_edit_rewrite()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'DSH catalog draft edits are immutable';
END
$$;
CREATE TRIGGER trg_catalog_draft_edit_immutable
BEFORE UPDATE OR DELETE ON __SCHEMA__.catalog_draft_edit_commands
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_catalog_draft_edit_rewrite();

-- Confirmed, immutable CSV manifest and per-row receipts. A run can be
-- resumed in bounded transactions; edits are recorded by the existing writer.
CREATE TABLE __SCHEMA__.catalog_import_runs (
    actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(actor_id)),
    run_id text NOT NULL CHECK (run_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    store_id text NOT NULL REFERENCES __SCHEMA__.stores(id) ON DELETE RESTRICT,
    request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
    manifest jsonb NOT NULL CHECK (jsonb_typeof(manifest) = 'object' AND
        manifest ? 'sourceSha256' AND jsonb_typeof(manifest->'sourceSha256') = 'string' AND
        manifest->>'sourceSha256' ~ '^[a-f0-9]{64}$' AND manifest ? 'rows' AND
        jsonb_typeof(manifest->'rows') = 'array' AND jsonb_array_length(manifest->'rows') BETWEEN 1 AND 5000),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (actor_id,run_id),
    UNIQUE (actor_id,run_id,store_id)
);
CREATE TABLE __SCHEMA__.catalog_import_outcomes (
    actor_id text NOT NULL,
    run_id text NOT NULL,
    store_id text NOT NULL,
    row_number integer NOT NULL CHECK (row_number BETWEEN 2 AND 5001),
    status text NOT NULL CHECK (status IN ('ACCEPTED','HELD','FAILED')),
    reason text NOT NULL CHECK (reason IN ('UPDATED','CREATED','UNSELECTED','DUPLICATE','INVALID_VALUES','AMBIGUOUS_OR_CHANGED','INELIGIBLE','STALE_VERSION_OR_NAME','OPERATION_CONFLICT')),
    offer_id text REFERENCES __SCHEMA__.offers(id) ON DELETE RESTRICT,
    result_version bigint,
    creation_operation_id text,
    created_offer_id text,
    created_result_version bigint,
    recorded_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (actor_id,run_id,row_number),
    FOREIGN KEY (actor_id,run_id,store_id) REFERENCES __SCHEMA__.catalog_import_runs(actor_id,run_id,store_id) ON DELETE RESTRICT,
    FOREIGN KEY (actor_id,store_id,offer_id,result_version) REFERENCES __SCHEMA__.catalog_draft_edit_commands(actor_id,store_id,offer_id,result_version) ON DELETE RESTRICT,
    FOREIGN KEY (actor_id,creation_operation_id,store_id,created_offer_id)
        REFERENCES __SCHEMA__.catalog_draft_commands(actor_id,operation_id,store_id,offer_id) ON DELETE RESTRICT,
    CHECK ((status='ACCEPTED' AND reason='UPDATED' AND offer_id IS NOT NULL AND result_version IS NOT NULL AND result_version BETWEEN 2 AND 9007199254740991
            AND creation_operation_id IS NULL AND created_offer_id IS NULL AND created_result_version IS NULL)
        OR (status='ACCEPTED' AND reason='CREATED' AND offer_id IS NULL AND result_version IS NULL
            AND creation_operation_id IS NOT NULL AND created_offer_id IS NOT NULL AND created_result_version=1)
        OR (status='FAILED' AND reason='OPERATION_CONFLICT' AND offer_id IS NULL AND result_version IS NULL
            AND creation_operation_id IS NULL AND created_offer_id IS NULL AND created_result_version IS NULL)
        OR (status='HELD' AND reason NOT IN ('UPDATED','CREATED','OPERATION_CONFLICT') AND offer_id IS NULL AND result_version IS NULL
            AND creation_operation_id IS NULL AND created_offer_id IS NULL AND created_result_version IS NULL))
);
CREATE TRIGGER trg_catalog_import_runs_immutable
BEFORE UPDATE OR DELETE ON __SCHEMA__.catalog_import_runs
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_catalog_draft_edit_rewrite();
CREATE TRIGGER trg_catalog_import_outcomes_immutable
BEFORE UPDATE OR DELETE ON __SCHEMA__.catalog_import_outcomes
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_catalog_draft_edit_rewrite();

-- Catalog categories are independent of commerce verticals, Store types and offers.
CREATE TABLE __SCHEMA__.catalog_categories (
    id text PRIMARY KEY CHECK (id ~ '^[a-z0-9-]{1,64}$'),
    vertical_id text NOT NULL REFERENCES __SCHEMA__.verticals(id) ON DELETE RESTRICT,
    parent_id text,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 160 AND name=trim(name) AND name !~ '[[:cntrl:]]'),
    active boolean NOT NULL,
    version bigint NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
    UNIQUE (vertical_id,id),
    FOREIGN KEY (vertical_id,parent_id) REFERENCES __SCHEMA__.catalog_categories(vertical_id,id) ON DELETE RESTRICT,
    CHECK (parent_id IS DISTINCT FROM id)
);
CREATE INDEX catalog_categories_parent ON __SCHEMA__.catalog_categories(vertical_id,parent_id);
CREATE FUNCTION __SCHEMA__.guard_catalog_category()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP='UPDATE' THEN
        IF (NEW.id,NEW.vertical_id,NEW.parent_id) IS DISTINCT FROM (OLD.id,OLD.vertical_id,OLD.parent_id)
            OR NEW.version <> OLD.version+1 THEN
            RAISE EXCEPTION 'immutable category identity or invalid revision' USING ERRCODE='23514';
        END IF;
    ELSIF NEW.version <> 1 THEN
        RAISE EXCEPTION 'invalid initial category revision' USING ERRCODE='23514';
    END IF;
    PERFORM id FROM __SCHEMA__.verticals WHERE id=NEW.vertical_id FOR UPDATE;
    -- The parent must already exist; immutable edges therefore cannot form a cycle.
    IF NEW.parent_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM __SCHEMA__.catalog_categories
        WHERE vertical_id=NEW.vertical_id AND id=NEW.parent_id AND (NOT NEW.active OR active)
    ) THEN
        RAISE EXCEPTION 'invalid category parent' USING ERRCODE='23514';
    END IF;
    IF NOT NEW.active AND EXISTS (
        SELECT 1 FROM __SCHEMA__.catalog_categories WHERE vertical_id=NEW.vertical_id AND parent_id=NEW.id AND active
    ) THEN
        RAISE EXCEPTION 'active category children' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_catalog_category_guard
BEFORE INSERT OR UPDATE ON __SCHEMA__.catalog_categories
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.guard_catalog_category();
CREATE TABLE __SCHEMA__.catalog_category_commands (
    actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(actor_id)),
    operation_id text NOT NULL CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
    vertical_id text NOT NULL,
    category_id text NOT NULL,
    parent_id text,
    name text NOT NULL,
    active boolean NOT NULL,
    version bigint NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
    committed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(actor_id,operation_id),
    UNIQUE(category_id,version),
    FOREIGN KEY(vertical_id,category_id) REFERENCES __SCHEMA__.catalog_categories(vertical_id,id) ON DELETE RESTRICT
);
CREATE TRIGGER trg_catalog_category_commands_immutable
BEFORE UPDATE OR DELETE ON __SCHEMA__.catalog_category_commands
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_catalog_draft_edit_rewrite();


-- Immutable, actor-scoped receipts for changes to the existing commerce registry.
CREATE TABLE __SCHEMA__.catalog_vertical_commands (
    actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(actor_id)),
    operation_id text NOT NULL CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
    vertical_id text NOT NULL REFERENCES __SCHEMA__.verticals(id) ON DELETE RESTRICT,
    active boolean NOT NULL,
    version bigint NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
    reason text NOT NULL CHECK (__SCHEMA__.valid_store_profile_text(reason,1,500)),
    committed_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
    PRIMARY KEY(actor_id,operation_id),
    UNIQUE(vertical_id,version)
);
CREATE TRIGGER trg_catalog_vertical_commands_immutable
BEFORE UPDATE OR DELETE ON __SCHEMA__.catalog_vertical_commands
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_catalog_draft_edit_rewrite();
