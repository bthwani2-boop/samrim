-- Isolated WLT owner baseline for Finance-verified beneficiary receiving
-- destinations and settlement intake records (governance/finance.md).
DO $isolation$
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR current_user <> 'bthwani_wlt_owner' THEN
        RAISE EXCEPTION 'WLT beneficiary settlement baseline requires isolated owner';
    END IF;
END;
$isolation$;

CREATE TABLE wlt.beneficiary_destinations (
    destination_id text PRIMARY KEY CHECK (destination_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    operation_id text NOT NULL UNIQUE CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    beneficiary_actor_id text NOT NULL CONSTRAINT beneficiary_destination_actor_domain CHECK (wlt.valid_actor_id(beneficiary_actor_id)),
    beneficiary_role text NOT NULL CHECK (beneficiary_role IN ('merchant', 'captain')),
    provider_id text NOT NULL CHECK (provider_id ~ '^[a-z0-9-]{2,64}$'),
    identifier_type text NOT NULL CHECK (identifier_type IN ('PHONE', 'ACCOUNT', 'WALLET_ID')),
    receiving_identifier text NOT NULL CHECK (char_length(receiving_identifier) BETWEEN 4 AND 128 AND receiving_identifier = btrim(receiving_identifier) AND receiving_identifier !~ '[[:cntrl:]]'),
    official_name text NOT NULL CHECK (char_length(official_name) BETWEEN 2 AND 160 AND official_name = btrim(official_name) AND official_name !~ '[[:cntrl:]]'),
    status text NOT NULL CHECK (status IN ('VERIFIED', 'REVOKED')),
    verified_by text NOT NULL CONSTRAINT beneficiary_destination_verifier_domain CHECK (wlt.valid_actor_id(verified_by)),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 300 AND reason = btrim(reason) AND reason !~ '[[:cntrl:]]'),
    recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp()
);
CREATE INDEX beneficiary_destinations_actor_role ON wlt.beneficiary_destinations(beneficiary_actor_id, beneficiary_role, recorded_at DESC);

CREATE TABLE wlt.settlement_intakes (
    intake_id text PRIMARY KEY CHECK (intake_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    operation_id text NOT NULL UNIQUE CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    beneficiary_actor_id text NOT NULL CONSTRAINT settlement_intake_actor_domain CHECK (wlt.valid_actor_id(beneficiary_actor_id)),
    beneficiary_role text NOT NULL CHECK (beneficiary_role IN ('merchant', 'captain')),
    store_id text CHECK (store_id IS NULL OR store_id ~ '^[a-z0-9-]{1,64}$'),
    requested_amount_yer bigint NOT NULL CHECK (requested_amount_yer > 0),
    currency text NOT NULL DEFAULT 'YER' CHECK (currency = 'YER'),
    destination_id text REFERENCES wlt.beneficiary_destinations(destination_id),
    intake_state text NOT NULL CHECK (intake_state IN ('FINANCE_REVIEW_REQUEST', 'READY_FOR_PAYOUT')),
    recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
    CHECK ((beneficiary_role = 'merchant' AND store_id IS NOT NULL) OR (beneficiary_role = 'captain' AND store_id IS NULL)),
    CHECK ((destination_id IS NULL AND intake_state = 'FINANCE_REVIEW_REQUEST') OR (destination_id IS NOT NULL AND intake_state = 'READY_FOR_PAYOUT'))
);
CREATE INDEX settlement_intakes_actor_role ON wlt.settlement_intakes(beneficiary_actor_id, beneficiary_role, recorded_at DESC);

CREATE TRIGGER beneficiary_destinations_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
ON wlt.beneficiary_destinations FOR EACH STATEMENT EXECUTE FUNCTION wlt.reject_funding_rewrite();
CREATE TRIGGER settlement_intakes_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
ON wlt.settlement_intakes FOR EACH STATEMENT EXECUTE FUNCTION wlt.reject_funding_rewrite();

CREATE VIEW wlt.current_beneficiary_destinations WITH (security_barrier = true) AS
SELECT DISTINCT ON (d.beneficiary_actor_id, d.beneficiary_role)
       d.destination_id, d.beneficiary_actor_id, d.beneficiary_role,
       d.provider_id, d.identifier_type, d.receiving_identifier,
       d.official_name, d.status, d.recorded_at
FROM wlt.beneficiary_destinations d
ORDER BY d.beneficiary_actor_id, d.beneficiary_role, d.recorded_at DESC, d.destination_id DESC;
REVOKE ALL ON wlt.current_beneficiary_destinations FROM PUBLIC;
GRANT SELECT ON wlt.current_beneficiary_destinations TO bthwani_wlt_runtime;

CREATE VIEW wlt.latest_settlement_intakes WITH (security_barrier = true) AS
SELECT DISTINCT ON (i.beneficiary_actor_id, i.beneficiary_role)
       i.intake_id, i.operation_id, i.beneficiary_actor_id, i.beneficiary_role,
       i.store_id, i.requested_amount_yer, i.currency,
       i.destination_id, i.intake_state, i.recorded_at
FROM wlt.settlement_intakes i
ORDER BY i.beneficiary_actor_id, i.beneficiary_role, i.recorded_at DESC, i.intake_id DESC;
REVOKE ALL ON wlt.latest_settlement_intakes FROM PUBLIC;
GRANT SELECT ON wlt.latest_settlement_intakes TO bthwani_wlt_runtime;

CREATE FUNCTION wlt.record_beneficiary_destination(
    p_destination text, p_operation text, p_actor text, p_role text,
    p_provider text, p_id_type text, p_identifier text, p_official_name text,
    p_status text, p_verified_by text, p_reason text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $dest$
DECLARE
    prior wlt.beneficiary_destinations%ROWTYPE;
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR current_user <> 'bthwani_wlt_owner'
        OR session_user NOT IN ('bthwani_wlt_owner', 'bthwani_wlt_runtime')
        OR current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'isolated owner/runtime read committed required' USING ERRCODE = '42501';
    END IF;
    IF p_destination IS NULL OR p_destination !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_operation IS NULL OR p_operation !~ '^[A-Za-z0-9._-]{8,128}$'
       OR wlt.valid_actor_id(p_actor) IS NOT TRUE
       OR p_role IS NULL OR p_role NOT IN ('merchant', 'captain')
       OR p_provider IS NULL OR p_provider !~ '^[a-z0-9-]{2,64}$'
       OR p_id_type IS NULL OR p_id_type NOT IN ('PHONE', 'ACCOUNT', 'WALLET_ID')
       OR p_identifier IS NULL OR char_length(p_identifier) NOT BETWEEN 4 AND 128 OR p_identifier <> btrim(p_identifier) OR p_identifier ~ '[[:cntrl:]]'
       OR p_official_name IS NULL OR char_length(p_official_name) NOT BETWEEN 2 AND 160 OR p_official_name <> btrim(p_official_name) OR p_official_name ~ '[[:cntrl:]]'
       OR p_status IS NULL OR p_status NOT IN ('VERIFIED', 'REVOKED')
       OR wlt.valid_actor_id(p_verified_by) IS NOT TRUE
       OR p_reason IS NULL OR char_length(p_reason) NOT BETWEEN 1 AND 300 OR p_reason <> btrim(p_reason) OR p_reason ~ '[[:cntrl:]]' THEN
        RAISE EXCEPTION 'invalid beneficiary destination' USING ERRCODE = '23514';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('wlt:beneficiary-dest:' || p_role || ':' || p_actor, 0));
    SELECT * INTO prior FROM wlt.beneficiary_destinations WHERE operation_id = p_operation;
    IF FOUND THEN
        IF prior.destination_id = p_destination AND prior.beneficiary_actor_id = p_actor
           AND prior.beneficiary_role = p_role AND prior.provider_id = p_provider
           AND prior.identifier_type = p_id_type AND prior.receiving_identifier = p_identifier
           AND prior.official_name = p_official_name AND prior.status = p_status
           AND prior.verified_by = p_verified_by AND prior.reason = p_reason THEN
            RETURN 'REPLAYED';
        END IF;
        RAISE EXCEPTION 'conflicting beneficiary destination replay' USING ERRCODE = '23505';
    END IF;
    INSERT INTO wlt.beneficiary_destinations (
        destination_id, operation_id, beneficiary_actor_id, beneficiary_role,
        provider_id, identifier_type, receiving_identifier, official_name,
        status, verified_by, reason
    ) VALUES (
        p_destination, p_operation, p_actor, p_role,
        p_provider, p_id_type, p_identifier, p_official_name,
        p_status, p_verified_by, p_reason
    );
    RETURN 'RECORDED';
END;
$dest$;

CREATE FUNCTION wlt.record_settlement_intake(
    p_intake text, p_operation text, p_actor text, p_role text, p_store text, p_amount bigint
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $intake$
DECLARE
    prior wlt.settlement_intakes%ROWTYPE;
    active_dest text;
    dest_status text;
    next_state text;
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR current_user <> 'bthwani_wlt_owner'
        OR session_user NOT IN ('bthwani_wlt_owner', 'bthwani_wlt_runtime')
        OR current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'isolated owner/runtime read committed required' USING ERRCODE = '42501';
    END IF;
    IF p_intake IS NULL OR p_intake !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_operation IS NULL OR p_operation !~ '^[A-Za-z0-9._-]{8,128}$'
       OR wlt.valid_actor_id(p_actor) IS NOT TRUE
       OR p_role IS NULL OR p_role NOT IN ('merchant', 'captain')
       OR (p_role = 'merchant' AND (p_store IS NULL OR p_store !~ '^[a-z0-9-]{1,64}$'))
       OR (p_role = 'captain' AND p_store IS NOT NULL)
       OR p_amount IS NULL OR p_amount <= 0 THEN
        RAISE EXCEPTION 'invalid settlement intake' USING ERRCODE = '23514';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('wlt:settlement-intake:' || p_role || ':' || p_actor, 0));
    SELECT * INTO prior FROM wlt.settlement_intakes WHERE operation_id = p_operation;
    IF FOUND THEN
        IF prior.intake_id = p_intake AND prior.beneficiary_actor_id = p_actor
           AND prior.beneficiary_role = p_role AND prior.store_id IS NOT DISTINCT FROM p_store
           AND prior.requested_amount_yer = p_amount THEN
            RETURN 'REPLAYED';
        END IF;
        RAISE EXCEPTION 'conflicting settlement intake replay' USING ERRCODE = '23505';
    END IF;
    SELECT d.destination_id, d.status INTO active_dest, dest_status
    FROM wlt.current_beneficiary_destinations d
    WHERE d.beneficiary_actor_id = p_actor AND d.beneficiary_role = p_role;
    IF FOUND AND dest_status = 'VERIFIED' THEN
        next_state := 'READY_FOR_PAYOUT';
    ELSE
        active_dest := NULL;
        next_state := 'FINANCE_REVIEW_REQUEST';
    END IF;
    INSERT INTO wlt.settlement_intakes (
        intake_id, operation_id, beneficiary_actor_id, beneficiary_role,
        store_id, requested_amount_yer, destination_id, intake_state
    ) VALUES (
        p_intake, p_operation, p_actor, p_role,
        p_store, p_amount, active_dest, next_state
    );
    RETURN 'RECORDED';
END;
$intake$;

REVOKE ALL ON FUNCTION wlt.record_beneficiary_destination(text, text, text, text, text, text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wlt.record_beneficiary_destination(text, text, text, text, text, text, text, text, text, text, text) TO bthwani_wlt_runtime;
REVOKE ALL ON FUNCTION wlt.record_settlement_intake(text, text, text, text, text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wlt.record_settlement_intake(text, text, text, text, text, bigint) TO bthwani_wlt_runtime;
