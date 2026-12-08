-- Fresh, disposable DSH schema. Owner: STORE_CAPTAIN_HANDOFF, FINAL_MILE_DELIVERY,
-- and CUSTOMER_PICKUP on the single canonical DSH Order engine (governance/fulfillment.md).
-- __SCHEMA__ requires a validated isolated test schema; never overlay retained data.

-- 1. Store-side handoff confirmation bound to Order, Store, and active assignment.
CREATE TABLE __SCHEMA__.store_handoff_confirmations (
    assignment_id text PRIMARY KEY REFERENCES __SCHEMA__.delivery_assignments(assignment_id) ON DELETE RESTRICT,
    order_id text NOT NULL REFERENCES __SCHEMA__.orders(order_id) ON DELETE RESTRICT,
    store_id text NOT NULL REFERENCES __SCHEMA__.stores(id) ON DELETE RESTRICT,
    confirmed_by_actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(confirmed_by_actor_id)),
    operation_id text NOT NULL UNIQUE CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    item_count integer NOT NULL CHECK (item_count BETWEEN 1 AND 10000),
    confirmed_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(confirmed_at))
);
CREATE INDEX idx_store_handoff_order ON __SCHEMA__.store_handoff_confirmations(order_id);

-- 2. Captain-side custody pickup completion; requires prior Store confirmation.
CREATE TABLE __SCHEMA__.captain_pickup_completions (
    assignment_id text PRIMARY KEY REFERENCES __SCHEMA__.store_handoff_confirmations(assignment_id) ON DELETE RESTRICT,
    order_id text NOT NULL UNIQUE REFERENCES __SCHEMA__.orders(order_id) ON DELETE RESTRICT,
    captain_actor_id text NOT NULL REFERENCES __SCHEMA__.captain_standing(actor_id) ON DELETE RESTRICT,
    operation_id text NOT NULL UNIQUE CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    proof_digest text NOT NULL UNIQUE CHECK (proof_digest ~ '^[0-9a-f]{64}$'),
    picked_up_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(picked_up_at))
);

-- 3. Final-mile delivery terminal outcome; requires committed Captain custody.
-- Operational proof is strictly distinct from WLT financial collection.
CREATE TABLE __SCHEMA__.order_delivery_outcomes (
    order_id text PRIMARY KEY REFERENCES __SCHEMA__.captain_pickup_completions(order_id) ON DELETE RESTRICT,
    assignment_id text NOT NULL UNIQUE REFERENCES __SCHEMA__.captain_pickup_completions(assignment_id) ON DELETE RESTRICT,
    captain_actor_id text NOT NULL REFERENCES __SCHEMA__.captain_standing(actor_id) ON DELETE RESTRICT,
    outcome text NOT NULL CHECK (outcome IN ('DELIVERED', 'FAILED_RETURNED_TO_STORE')),
    operation_id text NOT NULL UNIQUE CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    proof_digest text NOT NULL UNIQUE CHECK (proof_digest ~ '^[0-9a-f]{64}$'),
    notes text NOT NULL DEFAULT '' CHECK (char_length(notes) <= 300 AND notes !~ '[[:cntrl:]]'),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(recorded_at))
);

-- 4. Customer self-pickup completion on the same canonical Order engine.
CREATE TABLE __SCHEMA__.order_customer_pickups (
    order_id text PRIMARY KEY REFERENCES __SCHEMA__.orders(order_id) ON DELETE RESTRICT,
    store_id text NOT NULL REFERENCES __SCHEMA__.stores(id) ON DELETE RESTRICT,
    customer_actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(customer_actor_id)),
    released_by_actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(released_by_actor_id)),
    operation_id text NOT NULL UNIQUE CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    proof_digest text NOT NULL UNIQUE CHECK (proof_digest ~ '^[0-9a-f]{64}$'),
    completed_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(completed_at))
);

CREATE TRIGGER store_handoff_confirmations_immutable BEFORE UPDATE OR DELETE ON __SCHEMA__.store_handoff_confirmations
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER store_handoff_confirmations_no_truncate BEFORE TRUNCATE ON __SCHEMA__.store_handoff_confirmations
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();

CREATE TRIGGER captain_pickup_completions_immutable BEFORE UPDATE OR DELETE ON __SCHEMA__.captain_pickup_completions
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER captain_pickup_completions_no_truncate BEFORE TRUNCATE ON __SCHEMA__.captain_pickup_completions
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();

CREATE TRIGGER order_delivery_outcomes_immutable BEFORE UPDATE OR DELETE ON __SCHEMA__.order_delivery_outcomes
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER order_delivery_outcomes_no_truncate BEFORE TRUNCATE ON __SCHEMA__.order_delivery_outcomes
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();

CREATE TRIGGER order_customer_pickups_immutable BEFORE UPDATE OR DELETE ON __SCHEMA__.order_customer_pickups
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER order_customer_pickups_no_truncate BEFORE TRUNCATE ON __SCHEMA__.order_customer_pickups
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();

-- Enforce governance/fulfillment.md: after custody is committed, ordinary
-- pre-custody assignment release/reassignment is forbidden.
CREATE FUNCTION __SCHEMA__.guard_post_custody_assignment_release() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $guard$
BEGIN
    IF EXISTS (SELECT 1 FROM __SCHEMA__.captain_pickup_completions WHERE assignment_id = NEW.assignment_id) THEN
        RAISE EXCEPTION 'assignment cannot be released after captain custody is committed' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION __SCHEMA__.guard_post_custody_assignment_release() FROM PUBLIC;
CREATE TRIGGER trg_guard_post_custody_assignment_release
BEFORE INSERT ON __SCHEMA__.delivery_assignment_releases
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.guard_post_custody_assignment_release();

-- Store confirms handoff readiness for an active assignment on its own Order.
CREATE FUNCTION __SCHEMA__.confirm_store_handoff(
    p_assignment_id text,
    p_order_id text,
    p_store_id text,
    p_actor_id text,
    p_operation_id text,
    p_item_count integer
) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog AS $confirm$
DECLARE
    store_owner text;
    assign_row __SCHEMA__.delivery_assignments%ROWTYPE;
    intent_row __SCHEMA__.checkout_intents%ROWTYPE;
    prior __SCHEMA__.store_handoff_confirmations%ROWTYPE;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'store handoff confirmation requires read committed' USING ERRCODE = '25000';
    END IF;
    IF p_assignment_id IS NULL OR p_assignment_id !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_order_id IS NULL OR p_order_id !~ '^order-[A-Za-z0-9._-]{1,122}$'
       OR p_store_id IS NULL OR p_store_id !~ '^[a-z0-9-]{1,64}$'
       OR __SCHEMA__.valid_actor_id(p_actor_id) IS NOT TRUE
       OR p_operation_id IS NULL OR p_operation_id !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_item_count IS NULL OR p_item_count NOT BETWEEN 1 AND 10000 THEN
        RAISE EXCEPTION 'invalid store handoff confirmation input' USING ERRCODE = '23514';
    END IF;
    SELECT owner_actor_id INTO store_owner FROM __SCHEMA__.stores WHERE id = p_store_id FOR SHARE;
    IF NOT FOUND OR store_owner <> p_actor_id THEN
        RAISE EXCEPTION 'actor is not authorized for store' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO assign_row FROM __SCHEMA__.delivery_assignments WHERE assignment_id = p_assignment_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'delivery assignment not found' USING ERRCODE = '23514';
    END IF;
    IF assign_row.order_id <> p_order_id THEN
        RAISE EXCEPTION 'delivery assignment does not belong to order' USING ERRCODE = '23514';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('__SCHEMA__:dispatch-order:' || assign_row.order_id, 0));
    SELECT * INTO prior FROM __SCHEMA__.store_handoff_confirmations WHERE assignment_id = p_assignment_id;
    IF FOUND THEN
        IF ROW(prior.order_id, prior.store_id, prior.confirmed_by_actor_id, prior.operation_id, prior.item_count)
           IS DISTINCT FROM ROW(p_order_id, p_store_id, p_actor_id, p_operation_id, p_item_count) THEN
            RAISE EXCEPTION 'store handoff confirmation conflict' USING ERRCODE = '23505';
        END IF;
        RETURN 'REPLAYED';
    END IF;
    IF EXISTS (SELECT 1 FROM __SCHEMA__.delivery_assignment_releases WHERE assignment_id = p_assignment_id) THEN
        RAISE EXCEPTION 'cannot confirm handoff for released assignment' USING ERRCODE = '23514';
    END IF;
    SELECT i.* INTO intent_row
    FROM __SCHEMA__.orders o JOIN __SCHEMA__.checkout_intents i USING (checkout_id)
    WHERE o.order_id = assign_row.order_id;
    IF NOT FOUND OR intent_row.store_id <> p_store_id OR intent_row.fulfillment_mode <> 'BTHWANI_CAPTAIN' THEN
        RAISE EXCEPTION 'order store or fulfillment mode mismatch' USING ERRCODE = '42501';
    END IF;
    PERFORM __SCHEMA__.require_approved_platform_captain(assign_row.captain_actor_id);
    INSERT INTO __SCHEMA__.store_handoff_confirmations(
        assignment_id, order_id, store_id, confirmed_by_actor_id, operation_id, item_count
    ) VALUES (
        p_assignment_id, assign_row.order_id, p_store_id, p_actor_id, p_operation_id, p_item_count
    );
    RETURN 'HANDOFF_CONFIRMED';
END;
$confirm$;
REVOKE ALL ON FUNCTION __SCHEMA__.confirm_store_handoff(text, text, text, text, text, integer) FROM PUBLIC;

-- Assigned Captain completes custody transfer after Store confirmation.
CREATE FUNCTION __SCHEMA__.complete_captain_pickup(
    p_assignment_id text,
    p_captain_actor_id text,
    p_operation_id text,
    p_proof_digest text
) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog AS $pickup$
DECLARE
    assign_row __SCHEMA__.delivery_assignments%ROWTYPE;
    prior __SCHEMA__.captain_pickup_completions%ROWTYPE;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'captain pickup requires read committed' USING ERRCODE = '25000';
    END IF;
    IF p_assignment_id IS NULL OR p_assignment_id !~ '^[A-Za-z0-9._-]{8,128}$'
       OR __SCHEMA__.valid_actor_id(p_captain_actor_id) IS NOT TRUE
       OR p_operation_id IS NULL OR p_operation_id !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_proof_digest IS NULL OR p_proof_digest !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'invalid captain pickup input' USING ERRCODE = '23514';
    END IF;
    SELECT * INTO assign_row FROM __SCHEMA__.delivery_assignments WHERE assignment_id = p_assignment_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'delivery assignment not found' USING ERRCODE = '23514';
    END IF;
    IF assign_row.captain_actor_id <> p_captain_actor_id THEN
        RAISE EXCEPTION 'assignment belongs to another captain' USING ERRCODE = '42501';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('__SCHEMA__:dispatch-order:' || assign_row.order_id, 0));
    SELECT * INTO prior FROM __SCHEMA__.captain_pickup_completions WHERE assignment_id = p_assignment_id;
    IF FOUND THEN
        IF ROW(prior.captain_actor_id, prior.operation_id, prior.proof_digest)
           IS DISTINCT FROM ROW(p_captain_actor_id, p_operation_id, p_proof_digest) THEN
            RAISE EXCEPTION 'captain pickup conflict' USING ERRCODE = '23505';
        END IF;
        RETURN 'REPLAYED';
    END IF;
    IF EXISTS (SELECT 1 FROM __SCHEMA__.delivery_assignment_releases WHERE assignment_id = p_assignment_id) THEN
        RAISE EXCEPTION 'assignment was released before pickup' USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM __SCHEMA__.store_handoff_confirmations WHERE assignment_id = p_assignment_id) THEN
        RAISE EXCEPTION 'store handoff confirmation required before captain pickup' USING ERRCODE = '23514';
    END IF;
    PERFORM __SCHEMA__.require_approved_platform_captain(p_captain_actor_id);
    INSERT INTO __SCHEMA__.captain_pickup_completions(
        assignment_id, order_id, captain_actor_id, operation_id, proof_digest
    ) VALUES (
        p_assignment_id, assign_row.order_id, p_captain_actor_id, p_operation_id, p_proof_digest
    );
    RETURN 'PICKED_UP';
END;
$pickup$;
REVOKE ALL ON FUNCTION __SCHEMA__.complete_captain_pickup(text, text, text, text) FROM PUBLIC;

-- Custody-holding Captain records one terminal delivery or return-to-store outcome.
CREATE FUNCTION __SCHEMA__.record_delivery_outcome(
    p_assignment_id text,
    p_captain_actor_id text,
    p_outcome text,
    p_operation_id text,
    p_proof_digest text,
    p_notes text
) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog AS $deliver$
DECLARE
    custody __SCHEMA__.captain_pickup_completions%ROWTYPE;
    prior __SCHEMA__.order_delivery_outcomes%ROWTYPE;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'delivery outcome requires read committed' USING ERRCODE = '25000';
    END IF;
    IF p_assignment_id IS NULL OR p_assignment_id !~ '^[A-Za-z0-9._-]{8,128}$'
       OR __SCHEMA__.valid_actor_id(p_captain_actor_id) IS NOT TRUE
       OR p_outcome NOT IN ('DELIVERED', 'FAILED_RETURNED_TO_STORE')
       OR p_operation_id IS NULL OR p_operation_id !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_proof_digest IS NULL OR p_proof_digest !~ '^[0-9a-f]{64}$'
       OR p_notes IS NULL OR char_length(p_notes) > 300 OR p_notes ~ '[[:cntrl:]]' THEN
        RAISE EXCEPTION 'invalid delivery outcome input' USING ERRCODE = '23514';
    END IF;
    SELECT * INTO custody FROM __SCHEMA__.captain_pickup_completions WHERE assignment_id = p_assignment_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'captain custody required before recording delivery outcome' USING ERRCODE = '23514';
    END IF;
    IF custody.captain_actor_id <> p_captain_actor_id THEN
        RAISE EXCEPTION 'custody belongs to another captain' USING ERRCODE = '42501';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('__SCHEMA__:dispatch-order:' || custody.order_id, 0));
    SELECT * INTO prior FROM __SCHEMA__.order_delivery_outcomes WHERE order_id = custody.order_id;
    IF FOUND THEN
        IF ROW(prior.assignment_id, prior.captain_actor_id, prior.outcome, prior.operation_id, prior.proof_digest, prior.notes)
           IS DISTINCT FROM ROW(p_assignment_id, p_captain_actor_id, p_outcome, p_operation_id, p_proof_digest, p_notes) THEN
            RAISE EXCEPTION 'delivery outcome conflict' USING ERRCODE = '23505';
        END IF;
        RETURN 'REPLAYED';
    END IF;
    INSERT INTO __SCHEMA__.order_delivery_outcomes(
        order_id, assignment_id, captain_actor_id, outcome, operation_id, proof_digest, notes
    ) VALUES (
        custody.order_id, p_assignment_id, p_captain_actor_id, p_outcome, p_operation_id, p_proof_digest, p_notes
    );
    RETURN p_outcome;
END;
$deliver$;
REVOKE ALL ON FUNCTION __SCHEMA__.record_delivery_outcome(text, text, text, text, text, text) FROM PUBLIC;

-- Merchant-verified Customer self-pickup on the same canonical Order engine.
CREATE FUNCTION __SCHEMA__.complete_customer_pickup(
    p_order_id text,
    p_store_id text,
    p_customer_actor_id text,
    p_released_by_actor_id text,
    p_operation_id text,
    p_proof_digest text
) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog AS $cpickup$
DECLARE
    store_owner text;
    intent_row __SCHEMA__.checkout_intents%ROWTYPE;
    prior __SCHEMA__.order_customer_pickups%ROWTYPE;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'customer pickup requires read committed' USING ERRCODE = '25000';
    END IF;
    IF p_order_id IS NULL OR p_order_id !~ '^order-[A-Za-z0-9._-]{1,122}$'
       OR p_store_id IS NULL OR p_store_id !~ '^[a-z0-9-]{1,64}$'
       OR __SCHEMA__.valid_actor_id(p_customer_actor_id) IS NOT TRUE
       OR __SCHEMA__.valid_actor_id(p_released_by_actor_id) IS NOT TRUE
       OR p_operation_id IS NULL OR p_operation_id !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_proof_digest IS NULL OR p_proof_digest !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'invalid customer pickup input' USING ERRCODE = '23514';
    END IF;
    SELECT owner_actor_id INTO store_owner FROM __SCHEMA__.stores WHERE id = p_store_id FOR SHARE;
    IF NOT FOUND OR store_owner <> p_released_by_actor_id THEN
        RAISE EXCEPTION 'actor is not authorized for store' USING ERRCODE = '42501';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('__SCHEMA__:dispatch-order:' || p_order_id, 0));
    SELECT * INTO prior FROM __SCHEMA__.order_customer_pickups WHERE order_id = p_order_id;
    IF FOUND THEN
        IF ROW(prior.store_id, prior.customer_actor_id, prior.released_by_actor_id, prior.operation_id, prior.proof_digest)
           IS DISTINCT FROM ROW(p_store_id, p_customer_actor_id, p_released_by_actor_id, p_operation_id, p_proof_digest) THEN
            RAISE EXCEPTION 'customer pickup conflict' USING ERRCODE = '23505';
        END IF;
        RETURN 'REPLAYED';
    END IF;
    SELECT i.* INTO intent_row
    FROM __SCHEMA__.orders o JOIN __SCHEMA__.checkout_intents i USING (checkout_id)
    WHERE o.order_id = p_order_id;
    IF NOT FOUND OR intent_row.fulfillment_mode <> 'CUSTOMER_PICKUP' THEN
        RAISE EXCEPTION 'order is not eligible for customer pickup' USING ERRCODE = '23514';
    END IF;
    IF intent_row.store_id <> p_store_id OR intent_row.actor_id <> p_customer_actor_id THEN
        RAISE EXCEPTION 'store or customer mismatch for customer pickup' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM __SCHEMA__.order_transitions t
        WHERE t.order_id = p_order_id AND t.stage = 'READY_FOR_PICKUP'
    ) THEN
        RAISE EXCEPTION 'order is not ready for customer pickup' USING ERRCODE = '23514';
    END IF;
    INSERT INTO __SCHEMA__.order_customer_pickups(
        order_id, store_id, customer_actor_id, released_by_actor_id, operation_id, proof_digest
    ) VALUES (
        p_order_id, p_store_id, p_customer_actor_id, p_released_by_actor_id, p_operation_id, p_proof_digest
    );
    RETURN 'PICKED_UP_BY_CUSTOMER';
END;
$cpickup$;
REVOKE ALL ON FUNCTION __SCHEMA__.complete_customer_pickup(text, text, text, text, text, text) FROM PUBLIC;

-- Refine active_delivery_assignments so terminal delivery outcomes release the
-- Captain for subsequent orders while remaining immutable in delivery_assignments.
CREATE OR REPLACE VIEW __SCHEMA__.active_delivery_assignments AS
SELECT a.assignment_id, a.order_id, a.offer_id, a.captain_actor_id, a.assigned_by_actor_id, a.assigned_at
FROM __SCHEMA__.delivery_assignments a
WHERE NOT EXISTS (
    SELECT 1 FROM __SCHEMA__.delivery_assignment_releases r WHERE r.assignment_id = a.assignment_id
)
  AND NOT EXISTS (
    SELECT 1 FROM __SCHEMA__.order_delivery_outcomes o WHERE o.assignment_id = a.assignment_id
);

-- Terminal Orders (delivered, returned, or customer-picked-up) can never be
-- re-dispatched or re-assigned, even though the Captain is freed for new Orders.
CREATE FUNCTION __SCHEMA__.guard_terminal_order_dispatch()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $term$
BEGIN
    IF EXISTS (SELECT 1 FROM __SCHEMA__.order_delivery_outcomes WHERE order_id = NEW.order_id)
       OR EXISTS (SELECT 1 FROM __SCHEMA__.order_customer_pickups WHERE order_id = NEW.order_id) THEN
        RAISE EXCEPTION 'order already reached a terminal fulfillment outcome' USING ERRCODE = '23505';
    END IF;
    RETURN NEW;
END;
$term$;
REVOKE ALL ON FUNCTION __SCHEMA__.guard_terminal_order_dispatch() FROM PUBLIC;
CREATE TRIGGER trg_guard_terminal_order_dispatch_offer
BEFORE INSERT ON __SCHEMA__.dispatch_offers
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.guard_terminal_order_dispatch();
CREATE TRIGGER trg_guard_terminal_order_delivery_assignment
BEFORE INSERT ON __SCHEMA__.delivery_assignments
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.guard_terminal_order_dispatch();
