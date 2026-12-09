-- Fresh, disposable DSH schema. Owner: Captain standing, audit, applications.
-- __SCHEMA__ requires a validated isolated test schema; never overlay retained data.
CREATE TABLE __SCHEMA__.captain_standing (
    actor_id text PRIMARY KEY CHECK (__SCHEMA__.valid_actor_id(actor_id)),
    status text NOT NULL CHECK (status IN ('PENDING','APPROVED','SUSPENDED','REVOKED')),
    version bigint NOT NULL DEFAULT 1 CHECK (version BETWEEN 1 AND CASE status WHEN 'REVOKED' THEN 9007199254740991 WHEN 'SUSPENDED' THEN 9007199254740990 ELSE 9007199254740989 END),
    changed_by_actor text NOT NULL CHECK (__SCHEMA__.valid_actor_id(changed_by_actor)),
    change_reason text NOT NULL CHECK (char_length(trim(change_reason)) BETWEEN 1 AND 300),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- One owner fence covers first standing creation (including an absent row)
-- and subsequent standing updates. Readers share the actor-scoped creation
-- fence and lock an existing row until their fresh decision commits.
CREATE FUNCTION __SCHEMA__.captain_standing_lock_key(p_captain_actor_id text) RETURNS bigint
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog AS $key$
    SELECT hashtextextended('__SCHEMA__:captain-standing:' || p_captain_actor_id, 0);
$key$;
REVOKE ALL ON FUNCTION __SCHEMA__.captain_standing_lock_key(text) FROM PUBLIC;

CREATE FUNCTION __SCHEMA__.fence_captain_standing_creation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $create$
BEGIN
    PERFORM pg_advisory_xact_lock(__SCHEMA__.captain_standing_lock_key(NEW.actor_id));
    RETURN NEW;
END;
$create$;
REVOKE ALL ON FUNCTION __SCHEMA__.fence_captain_standing_creation() FROM PUBLIC;
CREATE TRIGGER captain_standing_creation_fenced BEFORE INSERT ON __SCHEMA__.captain_standing
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.fence_captain_standing_creation();

CREATE FUNCTION __SCHEMA__.captain_standing_for_eligibility(p_captain_actor_id text) RETURNS text
LANGUAGE plpgsql SET search_path = pg_catalog AS $standing$
DECLARE
    current_status text;
BEGIN
    PERFORM pg_advisory_xact_lock_shared(__SCHEMA__.captain_standing_lock_key(p_captain_actor_id));
    SELECT status INTO current_status FROM __SCHEMA__.captain_standing
    WHERE actor_id = p_captain_actor_id FOR SHARE;
    RETURN current_status;
END;
$standing$;
REVOKE ALL ON FUNCTION __SCHEMA__.captain_standing_for_eligibility(text) FROM PUBLIC;

-- Platform missions require affirmative approval. Store affiliation is
-- independent of public-pool standing but cannot bypass unsafe standing.
-- Both consume the same transaction-bound standing observation.
CREATE FUNCTION __SCHEMA__.require_approved_platform_captain(p_captain_actor_id text) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog AS $approved$
BEGIN
    IF __SCHEMA__.captain_standing_for_eligibility(p_captain_actor_id) IS DISTINCT FROM 'APPROVED' THEN
        RAISE EXCEPTION 'captain standing is not approved' USING ERRCODE = '23514';
    END IF;
END;
$approved$;
REVOKE ALL ON FUNCTION __SCHEMA__.require_approved_platform_captain(text) FROM PUBLIC;

CREATE FUNCTION __SCHEMA__.captain_standing_blocked(p_captain text) RETURNS boolean
LANGUAGE sql VOLATILE SET search_path = pg_catalog AS $blocked$
    SELECT coalesce(__SCHEMA__.captain_standing_for_eligibility(p_captain) IN ('SUSPENDED', 'REVOKED'), false);
$blocked$;
REVOKE ALL ON FUNCTION __SCHEMA__.captain_standing_blocked(text) FROM PUBLIC;

CREATE TABLE __SCHEMA__.captain_standing_commands (
    actor_id text NOT NULL REFERENCES __SCHEMA__.captain_standing(actor_id) ON DELETE RESTRICT,
    operation_id text NOT NULL CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
    resulting_version bigint NOT NULL CHECK (resulting_version BETWEEN 2 AND 9007199254740991),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (actor_id, operation_id)
);
CREATE TABLE __SCHEMA__.captain_standing_audit (
    actor_id text NOT NULL REFERENCES __SCHEMA__.captain_standing(actor_id) ON DELETE RESTRICT,
    version bigint NOT NULL CHECK (version BETWEEN 2 AND 9007199254740991),
    operation_id text NOT NULL,
    previous_status text NOT NULL CHECK (previous_status IN ('PENDING','APPROVED','SUSPENDED','REVOKED')),
    new_status text NOT NULL CHECK (new_status IN ('APPROVED','SUSPENDED','REVOKED')),
    CHECK (version <= CASE new_status WHEN 'REVOKED' THEN 9007199254740991 WHEN 'SUSPENDED' THEN 9007199254740990 ELSE 9007199254740989 END),
    acting_actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(acting_actor_id)),
    change_reason text NOT NULL CHECK (char_length(trim(change_reason)) BETWEEN 1 AND 300),
    changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (actor_id, version),
    UNIQUE (actor_id, operation_id),
    FOREIGN KEY (actor_id, operation_id)
        REFERENCES __SCHEMA__.captain_standing_commands(actor_id, operation_id) ON DELETE RESTRICT
);
-- Preserve every review and replay decision; the prior DSH schema already
-- defines reject_operational_audit_rewrite() in migration 002.
CREATE TRIGGER trg_captain_standing_audit_immutable
BEFORE UPDATE OR DELETE ON __SCHEMA__.captain_standing_audit
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER trg_captain_standing_commands_immutable
BEFORE UPDATE OR DELETE ON __SCHEMA__.captain_standing_commands
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER trg_captain_standing_no_delete
BEFORE DELETE ON __SCHEMA__.captain_standing
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();

CREATE TABLE __SCHEMA__.captain_interest (
  id bigint GENERATED ALWAYS AS IDENTITY (MAXVALUE 9007199254740991 NO CYCLE) PRIMARY KEY CHECK (id BETWEEN 1 AND 9007199254740991),
  name text NOT NULL CHECK (char_length(trim(name)) BETWEEN 4 AND 100),
  phone text NOT NULL UNIQUE CHECK (phone ~ '^7[0-9]{8}$'),
  city text NOT NULL CHECK (char_length(trim(city)) BETWEEN 2 AND 80),
  district text NOT NULL CHECK (char_length(trim(district)) BETWEEN 2 AND 100),
  vehicle_type text NOT NULL CHECK (vehicle_type IN ('MOTORCYCLE','ELECTRIC','BICYCLE','NONE')),
  plate_registered boolean,
  phone_type text NOT NULL CHECK (phone_type IN ('SMART','BASIC','NONE')),
  experienced boolean NOT NULL,
  experience_details text NOT NULL DEFAULT '' CHECK (char_length(experience_details) <= 200),
  contacted_at timestamptz,
  contacted_by_actor text CHECK (__SCHEMA__.valid_actor_id(contacted_by_actor)),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((vehicle_type IN ('MOTORCYCLE','ELECTRIC')) = (plate_registered IS NOT NULL)),
  CHECK (experienced OR experience_details = ''),
  CHECK ((contacted_at IS NULL) = (contacted_by_actor IS NULL))
);
CREATE INDEX idx_captain_interest_city_id ON __SCHEMA__.captain_interest(city,id DESC);
CREATE INDEX idx_captain_interest_vehicle_id ON __SCHEMA__.captain_interest(vehicle_type,id DESC);
CREATE INDEX idx_captain_interest_contacted_id ON __SCHEMA__.captain_interest((contacted_at IS NOT NULL),id DESC);
