-- Fresh, disposable DSH schema. Owner: CAPTAIN_DISPATCH offers and atomic assignment.
-- __SCHEMA__ requires a validated isolated test schema; never overlay retained data.

CREATE TABLE __SCHEMA__.dispatch_offers (
    offer_id text PRIMARY KEY CHECK (offer_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    order_id text NOT NULL REFERENCES __SCHEMA__.orders(order_id) ON DELETE RESTRICT,
    captain_actor_id text NOT NULL REFERENCES __SCHEMA__.captain_standing(actor_id) ON DELETE RESTRICT,
    batch_operation_id text NOT NULL CHECK (batch_operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    coarse_delivery_area text NOT NULL CHECK (
        char_length(coarse_delivery_area) BETWEEN 2 AND 120
        AND coarse_delivery_area = btrim(coarse_delivery_area)
        AND coarse_delivery_area !~ '[[:cntrl:]]'
    ),
    offered_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(offered_at)),
    expires_at timestamptz NOT NULL CHECK (isfinite(expires_at) AND expires_at > offered_at),
    UNIQUE (order_id, batch_operation_id, captain_actor_id)
);
CREATE INDEX idx_dispatch_offers_order ON __SCHEMA__.dispatch_offers(order_id);
CREATE INDEX idx_dispatch_offers_captain ON __SCHEMA__.dispatch_offers(captain_actor_id, expires_at DESC);

CREATE TABLE __SCHEMA__.dispatch_offer_outcomes (
    offer_id text PRIMARY KEY REFERENCES __SCHEMA__.dispatch_offers(offer_id) ON DELETE RESTRICT,
    outcome text NOT NULL CHECK (outcome IN ('ACCEPTED', 'DECLINED', 'EXPIRED', 'SUPERSEDED')),
    -- A caller command and an automatic consequence have different identities.
    -- The latter is identified by this offer's PK and its actual winning assignment.
    operation_id text UNIQUE CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    caused_by_assignment_id text,
    acting_actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(acting_actor_id)),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(recorded_at)),
    CHECK (
        (outcome IN ('ACCEPTED','DECLINED') AND operation_id IS NOT NULL AND caused_by_assignment_id IS NULL)
        OR (outcome IN ('EXPIRED','SUPERSEDED') AND operation_id IS NULL AND caused_by_assignment_id IS NOT NULL)
    )
);

CREATE TABLE __SCHEMA__.delivery_assignments (
    assignment_id text PRIMARY KEY CHECK (assignment_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    order_id text NOT NULL REFERENCES __SCHEMA__.orders(order_id) ON DELETE RESTRICT,
    offer_id text UNIQUE REFERENCES __SCHEMA__.dispatch_offers(offer_id) ON DELETE RESTRICT,
    captain_actor_id text NOT NULL REFERENCES __SCHEMA__.captain_standing(actor_id) ON DELETE RESTRICT,
    operation_id text NOT NULL UNIQUE CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    assigned_by_actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(assigned_by_actor_id)),
    assigned_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(assigned_at))
);
CREATE INDEX idx_delivery_assignments_order ON __SCHEMA__.delivery_assignments(order_id);
CREATE INDEX idx_delivery_assignments_captain ON __SCHEMA__.delivery_assignments(captain_actor_id);

ALTER TABLE __SCHEMA__.dispatch_offer_outcomes
    ADD CONSTRAINT dispatch_outcome_cause_assignment
    FOREIGN KEY (caused_by_assignment_id) REFERENCES __SCHEMA__.delivery_assignments(assignment_id) ON DELETE RESTRICT;

CREATE TABLE __SCHEMA__.delivery_assignment_releases (
    assignment_id text PRIMARY KEY REFERENCES __SCHEMA__.delivery_assignments(assignment_id) ON DELETE RESTRICT,
    operation_id text NOT NULL UNIQUE CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    released_by_actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(released_by_actor_id)),
    reason text NOT NULL CHECK (
        char_length(reason) BETWEEN 1 AND 300
        AND reason = btrim(reason)
        AND reason !~ '[[:cntrl:]]'
    ),
    released_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(released_at))
);

CREATE TRIGGER dispatch_offers_immutable BEFORE UPDATE OR DELETE ON __SCHEMA__.dispatch_offers
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER dispatch_offers_no_truncate BEFORE TRUNCATE ON __SCHEMA__.dispatch_offers
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();

CREATE TRIGGER dispatch_offer_outcomes_immutable BEFORE UPDATE OR DELETE ON __SCHEMA__.dispatch_offer_outcomes
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER dispatch_offer_outcomes_no_truncate BEFORE TRUNCATE ON __SCHEMA__.dispatch_offer_outcomes
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();

CREATE TRIGGER delivery_assignments_immutable BEFORE UPDATE OR DELETE ON __SCHEMA__.delivery_assignments
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER delivery_assignments_no_truncate BEFORE TRUNCATE ON __SCHEMA__.delivery_assignments
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();

CREATE TRIGGER delivery_assignment_releases_immutable BEFORE UPDATE OR DELETE ON __SCHEMA__.delivery_assignment_releases
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER delivery_assignment_releases_no_truncate BEFORE TRUNCATE ON __SCHEMA__.delivery_assignment_releases
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();

CREATE VIEW __SCHEMA__.active_delivery_assignments AS
SELECT a.assignment_id, a.order_id, a.offer_id, a.captain_actor_id, a.assigned_by_actor_id, a.assigned_at
FROM __SCHEMA__.delivery_assignments a
WHERE NOT EXISTS (
    SELECT 1 FROM __SCHEMA__.delivery_assignment_releases r WHERE r.assignment_id = a.assignment_id
);

-- Pre-acceptance projection exposes only coarse service-city delivery area,
-- never full Customer address or coordinates.
CREATE VIEW __SCHEMA__.open_dispatch_offers AS
SELECT o.offer_id, o.order_id, o.captain_actor_id, o.coarse_delivery_area, o.offered_at, o.expires_at
FROM __SCHEMA__.dispatch_offers o
WHERE o.expires_at > clock_timestamp()
  AND NOT EXISTS (
      SELECT 1 FROM __SCHEMA__.dispatch_offer_outcomes oc WHERE oc.offer_id = o.offer_id
  );

-- Issue a bounded dispatch offer for a READY_FOR_DISPATCH BTHWANI_CAPTAIN Order.
CREATE FUNCTION __SCHEMA__.issue_dispatch_offer(
    p_offer_id text,
    p_order_id text,
    p_captain_actor_id text,
    p_batch_op_id text,
    p_coarse_area text,
    p_expires_at timestamptz
) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog AS $issue$
DECLARE
    prior __SCHEMA__.dispatch_offers%ROWTYPE;
    order_mode text;
    captain_status text;
    decision_at timestamptz;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'dispatch offer requires read committed' USING ERRCODE = '25000';
    END IF;
    IF p_offer_id IS NULL OR p_offer_id !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_order_id IS NULL OR p_order_id !~ '^order-[A-Za-z0-9._-]{1,122}$'
       OR __SCHEMA__.valid_actor_id(p_captain_actor_id) IS NOT TRUE
       OR p_batch_op_id IS NULL OR p_batch_op_id !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_coarse_area IS NULL OR char_length(p_coarse_area) NOT BETWEEN 2 AND 120
       OR p_coarse_area <> btrim(p_coarse_area) OR p_coarse_area ~ '[[:cntrl:]]'
       OR p_expires_at IS NULL OR NOT isfinite(p_expires_at) THEN
        RAISE EXCEPTION 'invalid dispatch offer input' USING ERRCODE = '23514';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('__SCHEMA__:dispatch-order:' || p_order_id, 0));
    PERFORM pg_advisory_xact_lock(hashtextextended('__SCHEMA__:dispatch-captain:' || p_captain_actor_id, 0));
    SELECT * INTO prior FROM __SCHEMA__.dispatch_offers WHERE offer_id = p_offer_id;
    IF FOUND THEN
        IF ROW(prior.order_id, prior.captain_actor_id, prior.batch_operation_id, prior.coarse_delivery_area, prior.expires_at)
           IS DISTINCT FROM ROW(p_order_id, p_captain_actor_id, p_batch_op_id, p_coarse_area, p_expires_at) THEN
            RAISE EXCEPTION 'dispatch offer payload conflict' USING ERRCODE = '23505';
        END IF;
        RETURN 'REPLAYED';
    END IF;
    SELECT i.fulfillment_mode INTO order_mode
    FROM __SCHEMA__.orders o
    JOIN __SCHEMA__.checkout_intents i USING (checkout_id)
    WHERE o.order_id = p_order_id;
    IF NOT FOUND OR order_mode <> 'BTHWANI_CAPTAIN' THEN
        RAISE EXCEPTION 'order is not platform dispatchable' USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM __SCHEMA__.order_transitions t
        WHERE t.order_id = p_order_id AND t.stage = 'READY_FOR_DISPATCH'
    ) THEN
        RAISE EXCEPTION 'order is not ready for dispatch' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM __SCHEMA__.active_delivery_assignments WHERE order_id = p_order_id) THEN
        RAISE EXCEPTION 'order already has an active assignment' USING ERRCODE = '23505';
    END IF;
    SELECT status INTO captain_status FROM __SCHEMA__.captain_standing
    WHERE actor_id = p_captain_actor_id FOR SHARE;
    IF NOT FOUND OR captain_status <> 'APPROVED' THEN
        RAISE EXCEPTION 'captain standing is not approved' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM __SCHEMA__.active_delivery_assignments WHERE captain_actor_id = p_captain_actor_id) THEN
        RAISE EXCEPTION 'captain already has an active assignment' USING ERRCODE = '23505';
    END IF;
    decision_at := clock_timestamp();
    IF p_expires_at <= decision_at THEN
        RAISE EXCEPTION 'dispatch offer expiry must be in the future' USING ERRCODE = '23514';
    END IF;
    INSERT INTO __SCHEMA__.dispatch_offers(
        offer_id, order_id, captain_actor_id, batch_operation_id, coarse_delivery_area, offered_at, expires_at
    ) VALUES (
        p_offer_id, p_order_id, p_captain_actor_id, p_batch_op_id, p_coarse_area, decision_at, p_expires_at
    );
    RETURN 'OFFERED';
END;
$issue$;
REVOKE ALL ON FUNCTION __SCHEMA__.issue_dispatch_offer(text, text, text, text, text, timestamptz) FROM PUBLIC;

-- Atomic single-winner offer acceptance: revalidates standing, expiry, order and
-- captain exclusivity, records the sole assignment, and supersedes losing offers.
CREATE FUNCTION __SCHEMA__.accept_dispatch_offer(
    p_offer_id text,
    p_captain_actor_id text,
    p_assignment_id text,
    p_operation_id text
) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog AS $accept$
DECLARE
    offer_row __SCHEMA__.dispatch_offers%ROWTYPE;
    prior_assign __SCHEMA__.delivery_assignments%ROWTYPE;
    captain_status text;
    decision_at timestamptz;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'dispatch accept requires read committed' USING ERRCODE = '25000';
    END IF;
    IF p_offer_id IS NULL OR p_offer_id !~ '^[A-Za-z0-9._-]{8,128}$'
       OR __SCHEMA__.valid_actor_id(p_captain_actor_id) IS NOT TRUE
       OR p_assignment_id IS NULL OR p_assignment_id !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_operation_id IS NULL OR p_operation_id !~ '^[A-Za-z0-9._-]{8,128}$' THEN
        RAISE EXCEPTION 'invalid dispatch accept input' USING ERRCODE = '23514';
    END IF;
    SELECT * INTO offer_row FROM __SCHEMA__.dispatch_offers WHERE offer_id = p_offer_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'dispatch offer not found' USING ERRCODE = '23514';
    END IF;
    IF offer_row.captain_actor_id <> p_captain_actor_id THEN
        RAISE EXCEPTION 'dispatch offer belongs to another captain' USING ERRCODE = '42501';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('__SCHEMA__:dispatch-order:' || offer_row.order_id, 0));
    PERFORM pg_advisory_xact_lock(hashtextextended('__SCHEMA__:dispatch-captain:' || p_captain_actor_id, 0));
    SELECT * INTO prior_assign FROM __SCHEMA__.delivery_assignments WHERE operation_id = p_operation_id;
    IF FOUND THEN
        IF ROW(prior_assign.assignment_id, prior_assign.order_id, prior_assign.offer_id, prior_assign.captain_actor_id)
           IS DISTINCT FROM ROW(p_assignment_id, offer_row.order_id, p_offer_id, p_captain_actor_id) THEN
            RAISE EXCEPTION 'dispatch accept operation conflict' USING ERRCODE = '23505';
        END IF;
        RETURN 'REPLAYED';
    END IF;
    IF EXISTS (SELECT 1 FROM __SCHEMA__.delivery_assignments WHERE assignment_id = p_assignment_id) THEN
        RAISE EXCEPTION 'assignment id already used' USING ERRCODE = '23505';
    END IF;
    SELECT status INTO captain_status FROM __SCHEMA__.captain_standing
    WHERE actor_id = p_captain_actor_id FOR SHARE;
    IF NOT FOUND OR captain_status <> 'APPROVED' THEN
        RAISE EXCEPTION 'captain standing is not approved' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM __SCHEMA__.dispatch_offer_outcomes WHERE offer_id = p_offer_id) THEN
        RAISE EXCEPTION 'dispatch offer already resolved' USING ERRCODE = '23505';
    END IF;
    IF EXISTS (SELECT 1 FROM __SCHEMA__.active_delivery_assignments WHERE order_id = offer_row.order_id) THEN
        RAISE EXCEPTION 'order already assigned' USING ERRCODE = '23505';
    END IF;
    IF EXISTS (SELECT 1 FROM __SCHEMA__.active_delivery_assignments WHERE captain_actor_id = p_captain_actor_id) THEN
        RAISE EXCEPTION 'captain already has an active assignment' USING ERRCODE = '23505';
    END IF;
    decision_at := clock_timestamp();
    IF decision_at >= offer_row.expires_at THEN
        RAISE EXCEPTION 'dispatch offer expired' USING ERRCODE = '23514';
    END IF;
    INSERT INTO __SCHEMA__.dispatch_offer_outcomes(offer_id, outcome, operation_id, acting_actor_id, recorded_at)
    VALUES (p_offer_id, 'ACCEPTED', p_operation_id, p_captain_actor_id, decision_at);
    INSERT INTO __SCHEMA__.delivery_assignments(
        assignment_id, order_id, offer_id, captain_actor_id, operation_id, assigned_by_actor_id, assigned_at
    ) VALUES (
        p_assignment_id, offer_row.order_id, p_offer_id, p_captain_actor_id, p_operation_id, p_captain_actor_id, decision_at
    );
    -- Resolve siblings in one set operation at the same decision time.
    -- The immutable winning assignment is their causal identity, not a
    -- fabricated caller command ID or a truncation of another command.
    INSERT INTO __SCHEMA__.dispatch_offer_outcomes(
        offer_id, outcome, caused_by_assignment_id, acting_actor_id, recorded_at
    )
    SELECT o.offer_id, CASE WHEN o.expires_at <= decision_at THEN 'EXPIRED' ELSE 'SUPERSEDED' END,
        p_assignment_id, p_captain_actor_id, decision_at
    FROM __SCHEMA__.dispatch_offers o
    WHERE o.order_id = offer_row.order_id
      AND o.offer_id <> p_offer_id
      AND NOT EXISTS (SELECT 1 FROM __SCHEMA__.dispatch_offer_outcomes oc WHERE oc.offer_id = o.offer_id);
    RETURN 'ASSIGNED';
END;
$accept$;
REVOKE ALL ON FUNCTION __SCHEMA__.accept_dispatch_offer(text, text, text, text) FROM PUBLIC;

-- Durable Captain decline of a live offer.
CREATE FUNCTION __SCHEMA__.decline_dispatch_offer(
    p_offer_id text,
    p_captain_actor_id text,
    p_operation_id text
) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog AS $decline$
DECLARE
    offer_row __SCHEMA__.dispatch_offers%ROWTYPE;
    prior_outcome __SCHEMA__.dispatch_offer_outcomes%ROWTYPE;
    decision_at timestamptz;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'dispatch decline requires read committed' USING ERRCODE = '25000';
    END IF;
    IF p_offer_id IS NULL OR p_offer_id !~ '^[A-Za-z0-9._-]{8,128}$'
       OR __SCHEMA__.valid_actor_id(p_captain_actor_id) IS NOT TRUE
       OR p_operation_id IS NULL OR p_operation_id !~ '^[A-Za-z0-9._-]{8,128}$' THEN
        RAISE EXCEPTION 'invalid dispatch decline input' USING ERRCODE = '23514';
    END IF;
    SELECT * INTO offer_row FROM __SCHEMA__.dispatch_offers WHERE offer_id = p_offer_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'dispatch offer not found' USING ERRCODE = '23514';
    END IF;
    IF offer_row.captain_actor_id <> p_captain_actor_id THEN
        RAISE EXCEPTION 'dispatch offer belongs to another captain' USING ERRCODE = '42501';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('__SCHEMA__:dispatch-order:' || offer_row.order_id, 0));
    SELECT * INTO prior_outcome FROM __SCHEMA__.dispatch_offer_outcomes WHERE offer_id = p_offer_id;
    IF FOUND THEN
        IF prior_outcome.outcome = 'DECLINED' AND prior_outcome.operation_id = p_operation_id
           AND prior_outcome.acting_actor_id = p_captain_actor_id THEN
            RETURN 'REPLAYED';
        END IF;
        RAISE EXCEPTION 'dispatch offer already resolved' USING ERRCODE = '23505';
    END IF;
    decision_at := clock_timestamp();
    IF decision_at >= offer_row.expires_at THEN
        RAISE EXCEPTION 'dispatch offer expired' USING ERRCODE = '23514';
    END IF;
    INSERT INTO __SCHEMA__.dispatch_offer_outcomes(offer_id, outcome, operation_id, acting_actor_id, recorded_at)
    VALUES (p_offer_id, 'DECLINED', p_operation_id, p_captain_actor_id, decision_at);
    RETURN 'DECLINED';
END;
$decline$;
REVOKE ALL ON FUNCTION __SCHEMA__.decline_dispatch_offer(text, text, text) FROM PUBLIC;

-- Pre-custody assignment release (enables authorized Operations reassignment or cancellation).
CREATE FUNCTION __SCHEMA__.release_delivery_assignment(
    p_assignment_id text,
    p_actor_id text,
    p_operation_id text,
    p_reason text
) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog AS $release$
DECLARE
    assign_row __SCHEMA__.delivery_assignments%ROWTYPE;
    prior_rel __SCHEMA__.delivery_assignment_releases%ROWTYPE;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'assignment release requires read committed' USING ERRCODE = '25000';
    END IF;
    IF p_assignment_id IS NULL OR p_assignment_id !~ '^[A-Za-z0-9._-]{8,128}$'
       OR __SCHEMA__.valid_actor_id(p_actor_id) IS NOT TRUE
       OR p_operation_id IS NULL OR p_operation_id !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_reason IS NULL OR char_length(p_reason) NOT BETWEEN 1 AND 300
       OR p_reason <> btrim(p_reason) OR p_reason ~ '[[:cntrl:]]' THEN
        RAISE EXCEPTION 'invalid assignment release input' USING ERRCODE = '23514';
    END IF;
    SELECT * INTO assign_row FROM __SCHEMA__.delivery_assignments WHERE assignment_id = p_assignment_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'delivery assignment not found' USING ERRCODE = '23514';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('__SCHEMA__:dispatch-order:' || assign_row.order_id, 0));
    PERFORM pg_advisory_xact_lock(hashtextextended('__SCHEMA__:dispatch-captain:' || assign_row.captain_actor_id, 0));
    SELECT * INTO prior_rel FROM __SCHEMA__.delivery_assignment_releases WHERE assignment_id = p_assignment_id;
    IF FOUND THEN
        IF ROW(prior_rel.operation_id, prior_rel.released_by_actor_id, prior_rel.reason)
           IS DISTINCT FROM ROW(p_operation_id, p_actor_id, p_reason) THEN
            RAISE EXCEPTION 'assignment release conflict' USING ERRCODE = '23505';
        END IF;
        RETURN 'REPLAYED';
    END IF;
    INSERT INTO __SCHEMA__.delivery_assignment_releases(assignment_id, operation_id, released_by_actor_id, reason)
    VALUES (p_assignment_id, p_operation_id, p_actor_id, p_reason);
    RETURN 'RELEASED';
END;
$release$;
REVOKE ALL ON FUNCTION __SCHEMA__.release_delivery_assignment(text, text, text, text) FROM PUBLIC;
