-- Fresh, disposable DSH schema. Owner: cities, verticals, Stores.
-- __SCHEMA__ requires a validated isolated test schema; never overlay retained data.
CREATE SCHEMA __SCHEMA__;

-- Identity-owned opaque actor representation; no role or grant authority.
CREATE FUNCTION __SCHEMA__.valid_actor_id(actor text) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog AS $actor$
    SELECT octet_length(convert_to(actor, 'UTF8')) BETWEEN 1 AND 128
       AND actor COLLATE "C" !~ U&'[\0001-\001F\007F-\009F]'
       AND actor COLLATE "C" = btrim(actor, U&'\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000') COLLATE "C";
$actor$;
REVOKE ALL ON FUNCTION __SCHEMA__.valid_actor_id(text) FROM PUBLIC;

CREATE TABLE __SCHEMA__.public_revision (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    revision bigint NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991)
);
INSERT INTO __SCHEMA__.public_revision(singleton,revision) VALUES (true,0);
-- One revision advancement primitive shared by all DSH public projection writers.
CREATE FUNCTION __SCHEMA__.advance_public_revision() RETURNS bigint
LANGUAGE plpgsql SET search_path=pg_catalog AS $revision$
DECLARE next_revision bigint;
BEGIN
    UPDATE __SCHEMA__.public_revision SET revision=revision+1
    WHERE singleton AND revision >= 0 AND revision < 9007199254740991
    RETURNING revision INTO next_revision;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'public revision missing, invalid or exhausted' USING ERRCODE='23514';
    END IF;
    RETURN next_revision;
END
$revision$;
REVOKE ALL ON FUNCTION __SCHEMA__.advance_public_revision() FROM PUBLIC;
CREATE TABLE __SCHEMA__.service_cities (
    id text PRIMARY KEY CHECK (id ~ '^[a-z0-9-]{1,64}$'),
    active boolean NOT NULL,
    timezone_name text CONSTRAINT service_cities_timezone_name_valid CHECK (
        timezone_name IS NULL OR (char_length(timezone_name) BETWEEN 3 AND 64 AND timezone_name ~ '^[A-Za-z0-9_+/-]+$')
    )
);
-- A missing effective policy is deliberately unavailable; no implicit radius.
-- Versioned policy admission is separate from an address or Store registration.
CREATE TABLE __SCHEMA__.service_city_delivery_policies (
    city_id text PRIMARY KEY REFERENCES __SCHEMA__.service_cities(id) ON DELETE RESTRICT,
    version bigint NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
    radius_metres integer NOT NULL CHECK (radius_metres > 0),
    -- Nullable until a city tariff is approved. Same version as the geographic policy.
    distance_bands jsonb CHECK (distance_bands IS NULL OR (jsonb_typeof(distance_bands) = 'array' AND jsonb_array_length(distance_bands) BETWEEN 1 AND 30)),
    updated_at timestamptz NOT NULL DEFAULT transaction_timestamp()
);

-- Versioned command snapshots for the existing city delivery policy. No initial
-- business values are seeded; the command and current row commit together.
CREATE TABLE __SCHEMA__.service_city_delivery_policy_commands (
    city_id text NOT NULL REFERENCES __SCHEMA__.service_cities(id) ON DELETE RESTRICT,
    operation_id text NOT NULL CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
    acting_actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(acting_actor_id)),
    reason text NOT NULL CHECK (char_length(trim(reason)) BETWEEN 1 AND 300),
    resulting_version bigint NOT NULL CHECK (resulting_version BETWEEN 1 AND 9007199254740991),
    radius_metres integer NOT NULL CHECK (radius_metres > 0),
    distance_bands jsonb NOT NULL CHECK (jsonb_typeof(distance_bands) = 'array' AND jsonb_array_length(distance_bands) BETWEEN 1 AND 30),
    changed_at timestamptz NOT NULL,
    PRIMARY KEY(city_id, operation_id),
    UNIQUE(city_id, resulting_version)
);
CREATE FUNCTION __SCHEMA__.reject_delivery_policy_command_change()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'delivery policy command records are immutable';
END;
$$;
CREATE TRIGGER trg_delivery_policy_commands_immutable
BEFORE UPDATE OR DELETE ON __SCHEMA__.service_city_delivery_policy_commands
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_delivery_policy_command_change();
CREATE TABLE __SCHEMA__.verticals (
    id text PRIMARY KEY CHECK (id ~ '^[a-z0-9-]{1,64}$'),
    active boolean NOT NULL,
    version bigint NOT NULL DEFAULT 1 CHECK (version BETWEEN 1 AND 9007199254740991)
);
CREATE FUNCTION __SCHEMA__.guard_vertical_version() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $vertical$
BEGIN
    IF TG_OP='INSERT' THEN
        IF NEW.version <> 1 THEN
            RAISE EXCEPTION 'invalid initial vertical version' USING ERRCODE='23514';
        END IF;
    ELSE
        IF NEW.id IS DISTINCT FROM OLD.id OR NEW.version IS DISTINCT FROM OLD.version
            OR OLD.version >= 9007199254740991 THEN
            RAISE EXCEPTION 'immutable vertical identity or exhausted version' USING ERRCODE='23514';
        END IF;
        NEW.version := OLD.version+1;
    END IF;
    RETURN NEW;
END
$vertical$;
CREATE TRIGGER trg_vertical_version BEFORE INSERT OR UPDATE ON __SCHEMA__.verticals
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.guard_vertical_version();
-- Store draft metadata follows the exact owner/API Unicode scalar domain.
CREATE FUNCTION __SCHEMA__.valid_store_profile_text(value text, minimum integer, maximum integer)
RETURNS boolean LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog AS $text$
    SELECT char_length(value) BETWEEN minimum AND maximum
       AND value COLLATE "C" !~ U&'[\0001-\001F\007F-\009F]'
       AND value COLLATE "C" = btrim(value,U&'\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000') COLLATE "C";
$text$;
REVOKE ALL ON FUNCTION __SCHEMA__.valid_store_profile_text(text,integer,integer) FROM PUBLIC;

CREATE TABLE __SCHEMA__.stores (
    id text PRIMARY KEY CHECK (id ~ '^[a-z0-9-]{1,64}$'),
    owner_actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(owner_actor_id)),
    city_id text NOT NULL REFERENCES __SCHEMA__.service_cities(id),
    vertical_id text NOT NULL REFERENCES __SCHEMA__.verticals(id),
    relation text NOT NULL CHECK (relation IN ('MARKETPLACE','DIRECT')),
    name text NOT NULL CHECK (__SCHEMA__.valid_store_profile_text(name,1,120)),
    description text NOT NULL DEFAULT '' CHECK (__SCHEMA__.valid_store_profile_text(description,0,1000)),
    profile_version bigint NOT NULL DEFAULT 1 CHECK (profile_version BETWEEN 1 AND 9007199254740991),
    published boolean NOT NULL DEFAULT false,
    updated_at timestamptz NOT NULL DEFAULT now(),
    latitude double precision CHECK (latitude IS NULL OR latitude BETWEEN -90 AND 90),
    longitude double precision CHECK (longitude IS NULL OR longitude BETWEEN -180 AND 180),
    UNIQUE (id,vertical_id)
);
CREATE INDEX idx_stores_marketplace ON __SCHEMA__.stores (city_id,lower(name),id)
    WHERE published AND relation='MARKETPLACE';

-- Private Customer preferences, owned by DSH and never a publication grant.
CREATE TABLE __SCHEMA__.customer_favorite_stores (
    actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(actor_id)),
    store_id text NOT NULL REFERENCES __SCHEMA__.stores(id) ON DELETE RESTRICT,
    PRIMARY KEY (actor_id,store_id)
);
-- Immutable draft metadata edits: a Store remains the sole current record.
CREATE TABLE __SCHEMA__.store_profile_commands (
    actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(actor_id)),
    operation_id text NOT NULL CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    store_id text NOT NULL REFERENCES __SCHEMA__.stores(id) ON DELETE RESTRICT,
    expected_version bigint NOT NULL CHECK (expected_version BETWEEN 1 AND 9007199254740990),
    result_version bigint NOT NULL CHECK (result_version = expected_version + 1),
    old_name text NOT NULL CHECK (__SCHEMA__.valid_store_profile_text(old_name,1,120)),
    old_description text NOT NULL CHECK (__SCHEMA__.valid_store_profile_text(old_description,0,1000)),
    result_name text NOT NULL CHECK (__SCHEMA__.valid_store_profile_text(result_name,1,120)),
    result_description text NOT NULL CHECK (__SCHEMA__.valid_store_profile_text(result_description,0,1000)),
    changed_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
    PRIMARY KEY (actor_id,operation_id),
    UNIQUE (store_id,result_version)
);
CREATE FUNCTION __SCHEMA__.reject_store_profile_command_change()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Store profile command records are immutable';
END;
$$;
CREATE TRIGGER trg_store_profile_commands_immutable
BEFORE UPDATE OR DELETE ON __SCHEMA__.store_profile_commands
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_store_profile_command_change();

-- Fresh Stores start at version 1. Later draft transitions and their
-- immutable before/after receipts are a single transactional fact.
CREATE FUNCTION __SCHEMA__.require_store_profile_event() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $profile$
BEGIN
    IF TG_OP='INSERT' THEN
        IF NEW.profile_version<>1 THEN
            RAISE EXCEPTION 'Store profile must start at version 1' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END IF;
    IF ROW(OLD.name,OLD.description,OLD.profile_version)
       IS NOT DISTINCT FROM ROW(NEW.name,NEW.description,NEW.profile_version) THEN
        RETURN NEW;
    END IF;
    IF OLD.published OR NEW.published OR NEW.owner_actor_id<>OLD.owner_actor_id
        OR NEW.id<>OLD.id OR NEW.profile_version<>OLD.profile_version+1
        OR NOT EXISTS (
            SELECT 1 FROM __SCHEMA__.store_profile_commands c
            WHERE c.store_id=NEW.id AND c.actor_id=NEW.owner_actor_id
                AND c.expected_version=OLD.profile_version AND c.result_version=NEW.profile_version
                AND ROW(c.old_name,c.old_description) IS NOT DISTINCT FROM ROW(OLD.name,OLD.description)
                AND ROW(c.result_name,c.result_description) IS NOT DISTINCT FROM ROW(NEW.name,NEW.description)
        ) THEN
        RAISE EXCEPTION 'Store draft profile transition requires exact immutable command' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END;
$profile$;
REVOKE ALL ON FUNCTION __SCHEMA__.require_store_profile_event() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER trg_store_profile_requires_event
AFTER INSERT OR UPDATE ON __SCHEMA__.stores DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.require_store_profile_event();

CREATE FUNCTION __SCHEMA__.require_store_profile_snapshot() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $snapshot$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM __SCHEMA__.stores s
        WHERE s.id=NEW.store_id AND s.owner_actor_id=NEW.actor_id
            AND NOT s.published AND s.profile_version=NEW.result_version
            AND ROW(s.name,s.description) IS NOT DISTINCT FROM ROW(NEW.result_name,NEW.result_description)
    ) THEN
        RAISE EXCEPTION 'Store profile command requires its exact draft snapshot' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END;
$snapshot$;
REVOKE ALL ON FUNCTION __SCHEMA__.require_store_profile_snapshot() FROM PUBLIC;
CREATE TRIGGER trg_store_profile_command_snapshot
BEFORE INSERT ON __SCHEMA__.store_profile_commands
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.require_store_profile_snapshot();
