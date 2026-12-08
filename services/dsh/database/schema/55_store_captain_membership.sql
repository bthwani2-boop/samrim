-- Fresh, disposable DSH schema. Owner: STORE_CAPTAIN_MEMBERSHIP lifecycle
-- (invitations, accept/decline, expiry, suspend, restore, remove, leave).
-- __SCHEMA__ requires a validated isolated test schema; never overlay retained data.

CREATE TABLE __SCHEMA__.store_captain_invitations (
    invitation_id text PRIMARY KEY CHECK (invitation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    store_id text NOT NULL REFERENCES __SCHEMA__.stores(id) ON DELETE RESTRICT,
    captain_actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(captain_actor_id)),
    invited_by_actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(invited_by_actor_id)),
    operation_id text NOT NULL UNIQUE CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    label_name text NOT NULL CHECK (
        char_length(label_name) BETWEEN 2 AND 100
        AND label_name = btrim(label_name)
        AND label_name !~ '[[:cntrl:]]'
    ),
    invited_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(invited_at)),
    expires_at timestamptz NOT NULL CHECK (isfinite(expires_at) AND expires_at > invited_at)
);
CREATE INDEX idx_store_captain_invitations_pair ON __SCHEMA__.store_captain_invitations(store_id, captain_actor_id, expires_at DESC);
CREATE INDEX idx_store_captain_invitations_captain ON __SCHEMA__.store_captain_invitations(captain_actor_id, expires_at DESC);

CREATE TABLE __SCHEMA__.store_captain_invitation_outcomes (
    invitation_id text PRIMARY KEY REFERENCES __SCHEMA__.store_captain_invitations(invitation_id) ON DELETE RESTRICT,
    outcome text NOT NULL CHECK (outcome IN ('ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELLED')),
    -- Expiry is an owner consequence of the immutable deadline, not an
    -- invented actor command. Direct decisions retain their exact identity.
    operation_id text UNIQUE CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    acting_actor_id text CHECK (__SCHEMA__.valid_actor_id(acting_actor_id)),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(recorded_at)),
    CHECK (
        (outcome = 'EXPIRED' AND operation_id IS NULL AND acting_actor_id IS NULL)
        OR (outcome <> 'EXPIRED' AND operation_id IS NOT NULL AND acting_actor_id IS NOT NULL)
    )
);

CREATE TABLE __SCHEMA__.store_captain_memberships (
    store_id text NOT NULL REFERENCES __SCHEMA__.stores(id) ON DELETE RESTRICT,
    captain_actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(captain_actor_id)),
    status text NOT NULL CHECK (status IN ('ACTIVE', 'SUSPENDED', 'REMOVED', 'LEFT')),
    version bigint NOT NULL DEFAULT 1 CHECK (version BETWEEN 1 AND 9007199254740991),
    source_invitation_id text NOT NULL REFERENCES __SCHEMA__.store_captain_invitations(invitation_id) ON DELETE RESTRICT,
    changed_by_actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(changed_by_actor_id)),
    change_reason text NOT NULL CHECK (
        char_length(change_reason) BETWEEN 1 AND 300
        AND change_reason = btrim(change_reason)
        AND change_reason !~ '[[:cntrl:]]'
    ),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(updated_at)),
    PRIMARY KEY (store_id, captain_actor_id)
);
CREATE INDEX idx_store_captain_memberships_captain ON __SCHEMA__.store_captain_memberships(captain_actor_id, status);

CREATE TABLE __SCHEMA__.store_captain_membership_audit (
    store_id text NOT NULL,
    captain_actor_id text NOT NULL,
    version bigint NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
    operation_id text NOT NULL UNIQUE CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    previous_status text CHECK (previous_status IS NULL OR previous_status IN ('ACTIVE', 'SUSPENDED', 'REMOVED', 'LEFT')),
    new_status text NOT NULL CHECK (new_status IN ('ACTIVE', 'SUSPENDED', 'REMOVED', 'LEFT')),
    acting_actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(acting_actor_id)),
    change_reason text NOT NULL CHECK (
        char_length(change_reason) BETWEEN 1 AND 300
        AND change_reason = btrim(change_reason)
        AND change_reason !~ '[[:cntrl:]]'
    ),
    changed_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(changed_at)),
    PRIMARY KEY (store_id, captain_actor_id, version),
    FOREIGN KEY (store_id, captain_actor_id)
        REFERENCES __SCHEMA__.store_captain_memberships(store_id, captain_actor_id) ON DELETE RESTRICT
);

CREATE TRIGGER store_captain_invitations_immutable BEFORE UPDATE OR DELETE ON __SCHEMA__.store_captain_invitations
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER store_captain_invitations_no_truncate BEFORE TRUNCATE ON __SCHEMA__.store_captain_invitations
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();

CREATE TRIGGER store_captain_invitation_outcomes_immutable BEFORE UPDATE OR DELETE ON __SCHEMA__.store_captain_invitation_outcomes
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER store_captain_invitation_outcomes_no_truncate BEFORE TRUNCATE ON __SCHEMA__.store_captain_invitation_outcomes
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();

CREATE TRIGGER store_captain_memberships_no_delete BEFORE DELETE ON __SCHEMA__.store_captain_memberships
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER store_captain_memberships_no_truncate BEFORE TRUNCATE ON __SCHEMA__.store_captain_memberships
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();

CREATE TRIGGER store_captain_membership_audit_immutable BEFORE UPDATE OR DELETE ON __SCHEMA__.store_captain_membership_audit
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER store_captain_membership_audit_no_truncate BEFORE TRUNCATE ON __SCHEMA__.store_captain_membership_audit
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();

CREATE VIEW __SCHEMA__.open_store_captain_invitations AS
SELECT i.invitation_id, i.store_id, i.captain_actor_id, i.invited_by_actor_id, i.label_name, i.invited_at, i.expires_at
FROM __SCHEMA__.store_captain_invitations i
WHERE i.expires_at > clock_timestamp()
  AND NOT EXISTS (SELECT 1 FROM __SCHEMA__.store_captain_invitation_outcomes o WHERE o.invitation_id = i.invitation_id);

CREATE VIEW __SCHEMA__.active_store_captain_memberships AS
SELECT m.store_id, m.captain_actor_id, m.version, m.source_invitation_id, m.updated_at
FROM __SCHEMA__.store_captain_memberships m
WHERE m.status = 'ACTIVE';

-- Reconcile unresolved deadlines with the same Store/Captain lock used
-- by every invitation decision. One database time governs the transaction.
-- The immutable invitation deadline is effective even before materialization.
CREATE FUNCTION __SCHEMA__.settle_expired_store_captain_invitations(
    p_store_id text, p_captain_actor_id text
) RETURNS timestamptz LANGUAGE plpgsql SET search_path = pg_catalog AS $expire$
DECLARE
    decision_at timestamptz;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'store captain expiry requires read committed' USING ERRCODE = '25000';
    END IF;
    IF p_store_id IS NULL OR p_store_id !~ '^[a-z0-9-]{1,64}$'
       OR __SCHEMA__.valid_actor_id(p_captain_actor_id) IS NOT TRUE THEN
        RAISE EXCEPTION 'invalid store captain expiry input' USING ERRCODE = '23514';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('__SCHEMA__:store-captain:' || p_store_id || ':' || p_captain_actor_id, 0));
    decision_at := clock_timestamp();
    INSERT INTO __SCHEMA__.store_captain_invitation_outcomes(invitation_id, outcome, recorded_at)
    SELECT i.invitation_id, 'EXPIRED', decision_at
    FROM __SCHEMA__.store_captain_invitations i
    WHERE i.store_id = p_store_id AND i.captain_actor_id = p_captain_actor_id
      AND i.expires_at <= decision_at
      AND NOT EXISTS (SELECT 1 FROM __SCHEMA__.store_captain_invitation_outcomes o WHERE o.invitation_id = i.invitation_id);
    RETURN decision_at;
END;
$expire$;
REVOKE ALL ON FUNCTION __SCHEMA__.settle_expired_store_captain_invitations(text, text) FROM PUBLIC;

-- Authorized Store owner/delegate invites a specific Captain actor.
CREATE FUNCTION __SCHEMA__.invite_store_captain(
    p_invitation_id text,
    p_store_id text,
    p_captain_actor_id text,
    p_invited_by text,
    p_operation_id text,
    p_label_name text,
    p_expires_at timestamptz
) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog AS $invite$
DECLARE
    store_owner text;
    prior __SCHEMA__.store_captain_invitations%ROWTYPE;
    existing_status text;
    decision_at timestamptz;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'store captain invite requires read committed' USING ERRCODE = '25000';
    END IF;
    IF p_invitation_id IS NULL OR p_invitation_id !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_store_id IS NULL OR p_store_id !~ '^[a-z0-9-]{1,64}$'
       OR __SCHEMA__.valid_actor_id(p_captain_actor_id) IS NOT TRUE
       OR __SCHEMA__.valid_actor_id(p_invited_by) IS NOT TRUE
       OR p_operation_id IS NULL OR p_operation_id !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_label_name IS NULL OR char_length(p_label_name) NOT BETWEEN 2 AND 100
       OR p_label_name <> btrim(p_label_name) OR p_label_name ~ '[[:cntrl:]]'
       OR p_expires_at IS NULL OR NOT isfinite(p_expires_at) THEN
        RAISE EXCEPTION 'invalid store captain invite input' USING ERRCODE = '23514';
    END IF;
    SELECT owner_actor_id INTO store_owner FROM __SCHEMA__.stores WHERE id = p_store_id FOR SHARE;
    IF NOT FOUND OR store_owner <> p_invited_by THEN
        RAISE EXCEPTION 'actor is not authorized for store' USING ERRCODE = '42501';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('__SCHEMA__:store-captain:' || p_store_id || ':' || p_captain_actor_id, 0));
    SELECT * INTO prior FROM __SCHEMA__.store_captain_invitations WHERE operation_id = p_operation_id;
    IF FOUND THEN
        IF ROW(prior.invitation_id, prior.store_id, prior.captain_actor_id, prior.invited_by_actor_id, prior.label_name, prior.expires_at)
           IS DISTINCT FROM ROW(p_invitation_id, p_store_id, p_captain_actor_id, p_invited_by, p_label_name, p_expires_at) THEN
            RAISE EXCEPTION 'store captain invite conflict' USING ERRCODE = '23505';
        END IF;
        RETURN 'REPLAYED';
    END IF;
    IF __SCHEMA__.captain_standing_blocked(p_captain_actor_id) THEN
        RAISE EXCEPTION 'captain standing is suspended or revoked' USING ERRCODE = '23514';
    END IF;
    decision_at := __SCHEMA__.settle_expired_store_captain_invitations(p_store_id, p_captain_actor_id);
    IF p_expires_at <= decision_at THEN
        RAISE EXCEPTION 'store captain invitation expiry must be in the future' USING ERRCODE = '23514';
    END IF;
    SELECT status INTO existing_status FROM __SCHEMA__.store_captain_memberships
    WHERE store_id = p_store_id AND captain_actor_id = p_captain_actor_id;
    IF FOUND AND existing_status IN ('ACTIVE', 'SUSPENDED') THEN
        RAISE EXCEPTION 'store captain membership already exists' USING ERRCODE = '23505';
    END IF;
    IF EXISTS (
        SELECT 1 FROM __SCHEMA__.store_captain_invitations i
        WHERE i.store_id = p_store_id AND i.captain_actor_id = p_captain_actor_id
          AND NOT EXISTS (SELECT 1 FROM __SCHEMA__.store_captain_invitation_outcomes o WHERE o.invitation_id = i.invitation_id)
    ) THEN
        RAISE EXCEPTION 'open invitation already exists for store and captain' USING ERRCODE = '23505';
    END IF;
    INSERT INTO __SCHEMA__.store_captain_invitations(
        invitation_id, store_id, captain_actor_id, invited_by_actor_id, operation_id, label_name, invited_at, expires_at
    ) VALUES (
        p_invitation_id, p_store_id, p_captain_actor_id, p_invited_by, p_operation_id, p_label_name, decision_at, p_expires_at
    );
    RETURN 'INVITED';
END;
$invite$;
REVOKE ALL ON FUNCTION __SCHEMA__.invite_store_captain(text, text, text, text, text, text, timestamptz) FROM PUBLIC;

-- Both invited-Captain decisions share one authorization, replay,
-- deadline and outcome authority. EXPIRED is a committed refusal, not a
-- successful Captain command: the Go owner maps it to MEMBERSHIP_CONFLICT.
CREATE FUNCTION __SCHEMA__.decide_store_captain_invitation(
    p_invitation_id text,
    p_captain_actor_id text,
    p_operation_id text,
    p_decision text
) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog AS $decide$
DECLARE
    inv __SCHEMA__.store_captain_invitations%ROWTYPE;
    prior_outcome __SCHEMA__.store_captain_invitation_outcomes%ROWTYPE;
    existing __SCHEMA__.store_captain_memberships%ROWTYPE;
    next_version bigint;
    decision_at timestamptz;
    blocked boolean := false;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'store captain decision requires read committed' USING ERRCODE = '25000';
    END IF;
    IF p_invitation_id IS NULL OR p_invitation_id !~ '^[A-Za-z0-9._-]{8,128}$'
       OR __SCHEMA__.valid_actor_id(p_captain_actor_id) IS NOT TRUE
       OR p_operation_id IS NULL OR p_operation_id !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_decision IS NULL OR p_decision NOT IN ('ACCEPTED', 'DECLINED') THEN
        RAISE EXCEPTION 'invalid store captain decision input' USING ERRCODE = '23514';
    END IF;
    SELECT * INTO inv FROM __SCHEMA__.store_captain_invitations WHERE invitation_id = p_invitation_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'store captain invitation not found' USING ERRCODE = '23514';
    END IF;
    IF inv.captain_actor_id <> p_captain_actor_id THEN
        RAISE EXCEPTION 'store captain invitation belongs to another captain' USING ERRCODE = '42501';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('__SCHEMA__:store-captain:' || inv.store_id || ':' || p_captain_actor_id, 0));
    SELECT * INTO prior_outcome FROM __SCHEMA__.store_captain_invitation_outcomes WHERE invitation_id = p_invitation_id;
    IF FOUND THEN
        IF prior_outcome.outcome = p_decision AND prior_outcome.operation_id = p_operation_id
           AND prior_outcome.acting_actor_id = p_captain_actor_id THEN
            RETURN 'REPLAYED';
        END IF;
        IF prior_outcome.outcome = 'EXPIRED' THEN
            RETURN 'EXPIRED';
        END IF;
        RAISE EXCEPTION 'store captain invitation already resolved' USING ERRCODE = '23505';
    END IF;
    -- Decline needs no fresh standing; acceptance does. Expiry after a
    -- standing-lock wait still wins over any new acceptance.
    IF p_decision = 'ACCEPTED' AND clock_timestamp() < inv.expires_at THEN
        blocked := __SCHEMA__.captain_standing_blocked(p_captain_actor_id);
    END IF;
    decision_at := __SCHEMA__.settle_expired_store_captain_invitations(inv.store_id, p_captain_actor_id);
    IF decision_at >= inv.expires_at THEN
        RETURN 'EXPIRED';
    END IF;
    IF blocked THEN
        RAISE EXCEPTION 'captain standing is suspended or revoked' USING ERRCODE = '23514';
    END IF;
    INSERT INTO __SCHEMA__.store_captain_invitation_outcomes(invitation_id, outcome, operation_id, acting_actor_id, recorded_at)
    VALUES (p_invitation_id, p_decision, p_operation_id, p_captain_actor_id, decision_at);
    IF p_decision = 'DECLINED' THEN
        RETURN 'DECLINED';
    END IF;

    SELECT * INTO existing FROM __SCHEMA__.store_captain_memberships
    WHERE store_id = inv.store_id AND captain_actor_id = p_captain_actor_id;
    IF NOT FOUND THEN
        next_version := 1;
        INSERT INTO __SCHEMA__.store_captain_memberships(
            store_id, captain_actor_id, status, version, source_invitation_id, changed_by_actor_id, change_reason, updated_at
        ) VALUES (
            inv.store_id, p_captain_actor_id, 'ACTIVE', next_version, p_invitation_id, p_captain_actor_id, 'invitation accepted', decision_at
        );
        INSERT INTO __SCHEMA__.store_captain_membership_audit(
            store_id, captain_actor_id, version, operation_id, previous_status, new_status, acting_actor_id, change_reason, changed_at
        ) VALUES (
            inv.store_id, p_captain_actor_id, next_version, p_operation_id, NULL, 'ACTIVE', p_captain_actor_id, 'invitation accepted', decision_at
        );
    ELSE
        IF existing.status IN ('ACTIVE', 'SUSPENDED') THEN
            RAISE EXCEPTION 'store captain membership already active or suspended' USING ERRCODE = '23505';
        END IF;
        next_version := existing.version + 1;
        UPDATE __SCHEMA__.store_captain_memberships
        SET status = 'ACTIVE', version = next_version, source_invitation_id = p_invitation_id,
            changed_by_actor_id = p_captain_actor_id, change_reason = 're-invited and accepted',
            updated_at = decision_at
        WHERE store_id = inv.store_id AND captain_actor_id = p_captain_actor_id;
        INSERT INTO __SCHEMA__.store_captain_membership_audit(
            store_id, captain_actor_id, version, operation_id, previous_status, new_status, acting_actor_id, change_reason, changed_at
        ) VALUES (
            inv.store_id, p_captain_actor_id, next_version, p_operation_id, existing.status, 'ACTIVE', p_captain_actor_id, 're-invited and accepted', decision_at
        );
    END IF;
    RETURN 'ACCEPTED';
END;
$decide$;
REVOKE ALL ON FUNCTION __SCHEMA__.decide_store_captain_invitation(text, text, text, text) FROM PUBLIC;

-- Versioned membership lifecycle transitions: suspend, restore, remove, or Captain leave.
CREATE FUNCTION __SCHEMA__.change_store_captain_membership(
    p_store_id text,
    p_captain_actor_id text,
    p_expected_version bigint,
    p_new_status text,
    p_acting_actor_id text,
    p_operation_id text,
    p_reason text
) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog AS $change$
DECLARE
    store_owner text;
    current_row __SCHEMA__.store_captain_memberships%ROWTYPE;
    prior_audit __SCHEMA__.store_captain_membership_audit%ROWTYPE;
    next_version bigint;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'store captain membership change requires read committed' USING ERRCODE = '25000';
    END IF;
    IF p_store_id IS NULL OR p_store_id !~ '^[a-z0-9-]{1,64}$'
       OR __SCHEMA__.valid_actor_id(p_captain_actor_id) IS NOT TRUE
       OR p_expected_version IS NULL OR p_expected_version < 1 OR p_expected_version >= 9007199254740991
       OR p_new_status NOT IN ('ACTIVE', 'SUSPENDED', 'REMOVED', 'LEFT')
       OR __SCHEMA__.valid_actor_id(p_acting_actor_id) IS NOT TRUE
       OR p_operation_id IS NULL OR p_operation_id !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_reason IS NULL OR char_length(p_reason) NOT BETWEEN 1 AND 300
       OR p_reason <> btrim(p_reason) OR p_reason ~ '[[:cntrl:]]' THEN
        RAISE EXCEPTION 'invalid store captain membership change input' USING ERRCODE = '23514';
    END IF;
    IF p_new_status = 'LEFT' THEN
        IF p_acting_actor_id <> p_captain_actor_id THEN
            RAISE EXCEPTION 'only the exact captain may leave store membership' USING ERRCODE = '42501';
        END IF;
    ELSE
        SELECT owner_actor_id INTO store_owner FROM __SCHEMA__.stores WHERE id = p_store_id FOR SHARE;
        IF NOT FOUND OR store_owner <> p_acting_actor_id THEN
            RAISE EXCEPTION 'actor is not authorized for store' USING ERRCODE = '42501';
        END IF;
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('__SCHEMA__:store-captain:' || p_store_id || ':' || p_captain_actor_id, 0));
    SELECT * INTO prior_audit FROM __SCHEMA__.store_captain_membership_audit WHERE operation_id = p_operation_id;
    IF FOUND THEN
        IF ROW(prior_audit.store_id, prior_audit.captain_actor_id, prior_audit.version, prior_audit.new_status, prior_audit.acting_actor_id, prior_audit.change_reason)
           IS DISTINCT FROM ROW(p_store_id, p_captain_actor_id, p_expected_version + 1, p_new_status, p_acting_actor_id, p_reason) THEN
            RAISE EXCEPTION 'store captain membership change conflict' USING ERRCODE = '23505';
        END IF;
        RETURN 'REPLAYED';
    END IF;
    SELECT * INTO current_row FROM __SCHEMA__.store_captain_memberships
    WHERE store_id = p_store_id AND captain_actor_id = p_captain_actor_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'store captain membership not found' USING ERRCODE = '23514';
    END IF;
    IF current_row.version <> p_expected_version THEN
        RAISE EXCEPTION 'stale store captain membership version' USING ERRCODE = '23514';
    END IF;
    IF current_row.status IN ('REMOVED', 'LEFT') THEN
        RAISE EXCEPTION 'removed or left membership requires fresh invitation' USING ERRCODE = '23514';
    END IF;
    IF current_row.status = p_new_status THEN
        RAISE EXCEPTION 'no-op membership transition rejected' USING ERRCODE = '23514';
    END IF;
    IF p_new_status = 'ACTIVE' AND __SCHEMA__.captain_standing_blocked(p_captain_actor_id) THEN
        RAISE EXCEPTION 'cannot restore store membership for suspended or revoked captain' USING ERRCODE = '23514';
    END IF;
    next_version := current_row.version + 1;
    UPDATE __SCHEMA__.store_captain_memberships
    SET status = p_new_status, version = next_version, changed_by_actor_id = p_acting_actor_id,
        change_reason = p_reason, updated_at = clock_timestamp()
    WHERE store_id = p_store_id AND captain_actor_id = p_captain_actor_id;
    INSERT INTO __SCHEMA__.store_captain_membership_audit(
        store_id, captain_actor_id, version, operation_id, previous_status, new_status, acting_actor_id, change_reason
    ) VALUES (
        p_store_id, p_captain_actor_id, next_version, p_operation_id, current_row.status, p_new_status, p_acting_actor_id, p_reason
    );
    RETURN p_new_status;
END;
$change$;
REVOKE ALL ON FUNCTION __SCHEMA__.change_store_captain_membership(text, text, bigint, text, text, text, text) FROM PUBLIC;
