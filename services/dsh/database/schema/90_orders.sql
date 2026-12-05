-- Approved targets are immutable, scoped to the actual preparation modes and
-- milestones. The approval row is also its command receipt. No default target.
CREATE TABLE __SCHEMA__.order_stage_target_versions (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    fulfillment_mode text NOT NULL CHECK (fulfillment_mode IN ('BTHWANI_CAPTAIN','PARTNER_CAPTAIN','CUSTOMER_PICKUP')),
    stage text NOT NULL,
    version bigint NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
    operation_id text NOT NULL UNIQUE CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    target_minutes integer NOT NULL CHECK (target_minutes BETWEEN 1 AND 1440),
    warning_minutes integer NOT NULL CHECK (warning_minutes >= 0 AND warning_minutes < target_minutes),
    acting_actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(acting_actor_id)),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 300
        AND reason COLLATE "C" !~ U&'[\0001-\001F\007F-\009F]'
        AND reason COLLATE "C" = btrim(reason, U&'\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000') COLLATE "C"),
    effective_at timestamptz NOT NULL CHECK (isfinite(effective_at)),
    CHECK (stage IN ('CREATED','MERCHANT_ACCEPTED','PREPARING')
        OR (fulfillment_mode='BTHWANI_CAPTAIN' AND stage='READY_FOR_DISPATCH')
        OR (fulfillment_mode='PARTNER_CAPTAIN' AND stage='READY_FOR_STORE_CAPTAIN')
        OR (fulfillment_mode='CUSTOMER_PICKUP' AND stage='READY_FOR_PICKUP')),
    UNIQUE (fulfillment_mode,stage,version),
    UNIQUE (fulfillment_mode,stage,effective_at)
);

-- Approval and stage entry share the same transaction-scoped lock. Read
-- committed gives the waiter a fresh owner snapshot once the lock is held.
CREATE FUNCTION __SCHEMA__.lock_order_stage_target(mode text, milestone text) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $lock$
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'stage target write requires read committed' USING ERRCODE='25000';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('__SCHEMA__:order-stage-target:' || mode || ':' || milestone, 0));
END;
$lock$;
REVOKE ALL ON FUNCTION __SCHEMA__.lock_order_stage_target(text,text) FROM PUBLIC;

CREATE FUNCTION __SCHEMA__.admit_order_stage_target() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $target$
DECLARE
    last_version bigint;
    last_effective timestamptz;
BEGIN
    PERFORM __SCHEMA__.lock_order_stage_target(NEW.fulfillment_mode,NEW.stage);
    SELECT version,effective_at INTO last_version,last_effective
        FROM __SCHEMA__.order_stage_target_versions
        WHERE fulfillment_mode=NEW.fulfillment_mode AND stage=NEW.stage
        ORDER BY version DESC LIMIT 1;
    NEW.effective_at := clock_timestamp();
    IF NEW.version <> COALESCE(last_version,0)+1 OR
       (last_effective IS NOT NULL AND NEW.effective_at <= last_effective) THEN
        RAISE EXCEPTION 'stage target version or effective time conflict' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END;
$target$;
REVOKE ALL ON FUNCTION __SCHEMA__.admit_order_stage_target() FROM PUBLIC;
CREATE TRIGGER order_stage_target_admission BEFORE INSERT ON __SCHEMA__.order_stage_target_versions
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.admit_order_stage_target();
CREATE TRIGGER order_stage_target_immutable BEFORE UPDATE OR DELETE ON __SCHEMA__.order_stage_target_versions
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER order_stage_target_no_truncate BEFORE TRUNCATE ON __SCHEMA__.order_stage_target_versions
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();

-- Fresh DSH Order persistence. Only a future admitted confirmation command
-- may insert the original, verified commercial evidence. The serving role
-- has no write grant until quote, inventory and WLT admission are proven.
CREATE TABLE __SCHEMA__.orders (
    checkout_id text PRIMARY KEY REFERENCES __SCHEMA__.checkout_intents(checkout_id),
    order_id text GENERATED ALWAYS AS ('order-' || substring(checkout_id FROM 10)) STORED UNIQUE,
    quote_version bigint NOT NULL CHECK (quote_version BETWEEN 1 AND 9007199254740991),
    quote_expires_at timestamptz NOT NULL,
    agreement_version bigint NOT NULL CHECK (agreement_version BETWEEN 1 AND 9007199254740991),
    cancellation_policy text NOT NULL CHECK (cancellation_policy IN ('OPERATIONS_ONLY','CLIENT_BEFORE_ACCEPTANCE')),
    quote_payload bytea NOT NULL CHECK (octet_length(quote_payload) BETWEEN 2 AND 262144),
    quote_digest text NOT NULL CHECK (quote_digest = encode(sha256(quote_payload),'hex')),
    stage_target_id bigint REFERENCES __SCHEMA__.order_stage_target_versions(id),
    confirmed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    CHECK (isfinite(confirmed_at) AND isfinite(quote_expires_at) AND confirmed_at < quote_expires_at)
);

CREATE TRIGGER order_confirmation_immutable BEFORE UPDATE OR DELETE ON __SCHEMA__.orders
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER order_confirmation_no_truncate BEFORE TRUNCATE ON __SCHEMA__.orders
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();

-- Append-only evidence of the currently admitted preparation chain. The
-- domain writer derives the transition; storage admits only its legal
-- milestone tuples and contiguous predecessor. CREATED is implicit at v1.
CREATE TABLE __SCHEMA__.order_transitions (
    order_id text NOT NULL REFERENCES __SCHEMA__.orders(order_id),
    version bigint NOT NULL,
    previous_version bigint GENERATED ALWAYS AS (CASE WHEN version > 2 THEN version-1 END) STORED,
    acting_actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(acting_actor_id)),
    operation_id text NOT NULL CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    action text NOT NULL,
    stage text NOT NULL,
    stage_target_id bigint REFERENCES __SCHEMA__.order_stage_target_versions(id),
    occurred_at timestamptz NOT NULL DEFAULT statement_timestamp()
        CHECK (occurred_at >= TIMESTAMPTZ '0001-01-01 00:00:00+00' AND occurred_at < TIMESTAMPTZ '10000-01-01 00:00:00+00'),
    CONSTRAINT order_transition_milestone CHECK (
        (version=2 AND action='ACCEPT' AND stage='MERCHANT_ACCEPTED') OR
        (version=3 AND action='START_PREPARATION' AND stage='PREPARING') OR
        (version=4 AND action='MARK_READY' AND stage IN ('READY_FOR_DISPATCH','READY_FOR_STORE_CAPTAIN','READY_FOR_PICKUP'))
    ),
    PRIMARY KEY (order_id,version),
    UNIQUE (order_id,operation_id),
    FOREIGN KEY (order_id,previous_version) REFERENCES __SCHEMA__.order_transitions(order_id,version)
);
CREATE TRIGGER order_transition_immutable BEFORE UPDATE OR DELETE ON __SCHEMA__.order_transitions
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER order_transition_no_truncate BEFORE TRUNCATE ON __SCHEMA__.order_transitions
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();

-- Pin the approved target in the same immutable row as the canonical entry
-- event, including verified absence. A later approval cannot rewrite it.
CREATE FUNCTION __SCHEMA__.pin_order_stage_target() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $pin$
DECLARE
    mode text;
    milestone text;
    started timestamptz;
BEGIN
    IF TG_TABLE_NAME='orders' THEN
        SELECT fulfillment_mode INTO mode FROM __SCHEMA__.checkout_intents
            WHERE checkout_id=NEW.checkout_id;
        milestone := 'CREATED';
        started := NEW.confirmed_at;
    ELSE
        SELECT i.fulfillment_mode INTO mode
            FROM __SCHEMA__.orders o JOIN __SCHEMA__.checkout_intents i USING(checkout_id)
            WHERE o.order_id=NEW.order_id;
        milestone := NEW.stage;
        started := NEW.occurred_at;
    END IF;
    NEW.stage_target_id := NULL;
    IF mode IS NULL OR milestone IS NULL OR started IS NULL OR NOT isfinite(started) THEN
        RETURN NEW;
    END IF;
    PERFORM __SCHEMA__.lock_order_stage_target(mode,milestone);
    IF started <= clock_timestamp() THEN
        SELECT id INTO NEW.stage_target_id FROM __SCHEMA__.order_stage_target_versions
            WHERE fulfillment_mode=mode AND stage=milestone AND effective_at<=started
            ORDER BY effective_at DESC LIMIT 1;
    END IF;
    RETURN NEW;
END;
$pin$;
REVOKE ALL ON FUNCTION __SCHEMA__.pin_order_stage_target() FROM PUBLIC;
CREATE TRIGGER order_confirmation_stage_target BEFORE INSERT ON __SCHEMA__.orders
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.pin_order_stage_target();
CREATE TRIGGER order_transition_stage_target BEFORE INSERT ON __SCHEMA__.order_transitions
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.pin_order_stage_target();

-- The ready event and its single purchaser intent commit atomically. Bind the
-- projection to the immutable checkout mode: a conflicting mode or absent
-- purchaser aborts the statement rather than publishing false readiness.
CREATE FUNCTION __SCHEMA__.project_order_ready_notification() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $intent$
BEGIN
    INSERT INTO __SCHEMA__.actor_notifications(recipient_actor_id,event_id,kind,occurred_at)
        SELECT i.actor_id,'order-ready-'||substring(NEW.order_id FROM 7),'ORDER_READY',NEW.occurred_at
        FROM __SCHEMA__.orders AS o JOIN __SCHEMA__.checkout_intents AS i USING (checkout_id)
        WHERE o.order_id=NEW.order_id AND NEW.stage=CASE i.fulfillment_mode
            WHEN 'BTHWANI_CAPTAIN' THEN 'READY_FOR_DISPATCH'
            WHEN 'PARTNER_CAPTAIN' THEN 'READY_FOR_STORE_CAPTAIN'
            WHEN 'CUSTOMER_PICKUP' THEN 'READY_FOR_PICKUP'
        END;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'order readiness conflicts with confirmed fulfillment mode' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END;
$intent$;
REVOKE ALL ON FUNCTION __SCHEMA__.project_order_ready_notification() FROM PUBLIC;
CREATE TRIGGER project_order_ready_notification AFTER INSERT ON __SCHEMA__.order_transitions
FOR EACH ROW WHEN (NEW.action='MARK_READY')
EXECUTE FUNCTION __SCHEMA__.project_order_ready_notification();
