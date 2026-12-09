-- Fresh isolated WLT ledger baseline. No retained database upgrades.
DO $isolation$
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR current_user <> 'bthwani_wlt_owner' THEN
        RAISE EXCEPTION 'WLT development migration requires the isolated owner';
    END IF;
END;
$isolation$;

-- This dedicated nonspatial database has no application consumer of public.
-- Close the default PostgreSQL namespace before creating the WLT owner schema.
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA wlt;
REVOKE ALL ON SCHEMA wlt FROM PUBLIC;
-- PostgreSQL adds PUBLIC EXECUTE to new routines by default. This revoke
-- must be global for the dedicated owner for its schema grants to stay explicit.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- Identity owns the actor reference; WLT persists the same nonempty UTF-8
-- byte domain without trimming, normalization or locale-dependent classes.
-- PostgreSQL text already excludes NUL and malformed server-encoding text.
CREATE FUNCTION wlt.valid_actor_id(actor text) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog AS $actor$
    SELECT octet_length(convert_to(actor, 'UTF8')) BETWEEN 1 AND 128
       AND actor COLLATE "C" !~ U&'[\0001-\001F\007F-\009F]'
       AND actor COLLATE "C" = btrim(actor, U&'\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000') COLLATE "C";
$actor$;
REVOKE ALL ON FUNCTION wlt.valid_actor_id(text) FROM PUBLIC;

-- One immutable fact fixes role-scoped personal funding, net clearing and provider expense.
-- The funding operation and the external evidence each identify at most one row.
CREATE TABLE wlt.wallet_funding_journal (
    funding_id text PRIMARY KEY CHECK (funding_id ~ '^[a-zA-Z0-9._-]{8,128}$'),
    actor_id text NOT NULL CONSTRAINT wallet_funding_actor_domain CHECK (wlt.valid_actor_id(actor_id)),
    beneficiary_role text NOT NULL CONSTRAINT wallet_funding_role_domain CHECK (beneficiary_role IN ('customer','captain')),
    provider_id text NOT NULL CHECK (provider_id ~ '^[a-z0-9-]{1,64}$'),
    provider_reference text NOT NULL CHECK (char_length(provider_reference) BETWEEN 1 AND 128 AND btrim(provider_reference) = provider_reference),
    amount_yer bigint NOT NULL CHECK (amount_yer > 0),
    provider_fee_yer bigint NOT NULL CONSTRAINT wallet_funding_fee_domain CHECK (provider_fee_yer >= 0 AND provider_fee_yer <= amount_yer),
    currency text NOT NULL DEFAULT 'YER' CHECK (currency = 'YER'),
    posted_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
    reverses_funding_id text UNIQUE REFERENCES wlt.wallet_funding_journal(funding_id),
    UNIQUE (provider_id, provider_reference),
    -- The immutable instant must be readable by the canonical UTC funding API.
    -- PostgreSQL stores microseconds; the open bounds also exclude infinities.
    CONSTRAINT wallet_funding_posted_at_domain
        CHECK (posted_at > TIMESTAMPTZ '0001-01-01 00:00:00+00'
           AND posted_at < TIMESTAMPTZ '10000-01-01 00:00:00+00'),
    CONSTRAINT wallet_funding_reversal_provider
        CHECK ((reverses_funding_id IS NOT NULL) = (provider_id = 'sandbox-reversal'))
);
CREATE INDEX wallet_funding_actor ON wlt.wallet_funding_journal (beneficiary_role, actor_id);

CREATE FUNCTION wlt.reject_funding_rewrite() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $immutable$
BEGIN
    RAISE EXCEPTION 'Posted WLT journals are immutable' USING ERRCODE = '23514';
END;
$immutable$;
REVOKE ALL ON FUNCTION wlt.reject_funding_rewrite() FROM PUBLIC;
CREATE TRIGGER wallet_funding_immutable
BEFORE UPDATE OR DELETE OR TRUNCATE ON wlt.wallet_funding_journal
FOR EACH STATEMENT EXECUTE FUNCTION wlt.reject_funding_rewrite();


CREATE INDEX wallet_funding_history_page_idx
    ON wlt.wallet_funding_journal (beneficiary_role, actor_id, posted_at DESC, funding_id DESC);

-- Journal integrity is part of the core owner, regardless of sandbox installation.
CREATE FUNCTION wlt.verify_funding_reversal() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $verification$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM wlt.wallet_funding_journal AS original
        WHERE original.funding_id = NEW.reverses_funding_id
          AND original.provider_id = 'sandbox'
          AND original.provider_reference = NEW.provider_reference
          AND original.actor_id = NEW.actor_id
          AND original.beneficiary_role = NEW.beneficiary_role
          AND original.amount_yer = NEW.amount_yer
          AND original.provider_fee_yer = NEW.provider_fee_yer
          AND original.currency = NEW.currency
          AND original.posted_at <= NEW.posted_at
    ) THEN
        RAISE EXCEPTION 'Reversal must match the original sandbox posting' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$verification$;
REVOKE ALL ON FUNCTION wlt.verify_funding_reversal() FROM PUBLIC;
CREATE TRIGGER wallet_funding_reversal_matches_original
BEFORE INSERT ON wlt.wallet_funding_journal
FOR EACH ROW WHEN (NEW.reverses_funding_id IS NOT NULL)
EXECUTE FUNCTION wlt.verify_funding_reversal();

-- Independent WLT relationship decisions. No operational or membership
-- status grants financial authority. Terms identity and history are immutable.
CREATE TABLE wlt.captain_financial_relationship_events (
    actor_id text NOT NULL CHECK (wlt.valid_actor_id(actor_id)),
    revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
    operation_id text NOT NULL UNIQUE CHECK (operation_id ~ '^[a-zA-Z0-9._-]{8,128}$'),
    action text NOT NULL CHECK (action IN ('PROPOSE','ACCEPT','ACTIVATE','END_CAPTAIN','END_FINANCE')),
    terms_digest text NOT NULL CHECK (terms_digest ~ '^[0-9a-f]{64}$'),
    performed_by text NOT NULL CHECK (wlt.valid_actor_id(performed_by)),
    dsh_standing_version bigint CHECK (dsh_standing_version BETWEEN 1 AND 9007199254740989),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (actor_id, revision),
    CHECK ((action = 'ACCEPT') = (dsh_standing_version IS NOT NULL)),
    CHECK ((action IN ('ACCEPT','END_CAPTAIN')) = (performed_by = actor_id))
);
REVOKE ALL ON wlt.captain_financial_relationship_events FROM PUBLIC;
CREATE TRIGGER captain_financial_relationship_immutable
BEFORE UPDATE OR DELETE OR TRUNCATE ON wlt.captain_financial_relationship_events
FOR EACH STATEMENT EXECUTE FUNCTION wlt.reject_funding_rewrite();

CREATE FUNCTION wlt.lock_captain_financial_relationship(beneficiary text) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog AS $lock$
BEGIN
    IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'Captain relationship requires a current transaction snapshot' USING ERRCODE='23514';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('wlt:captain-financial-relationship:' || beneficiary, 0));
END;
$lock$;
REVOKE ALL ON FUNCTION wlt.lock_captain_financial_relationship(text) FROM PUBLIC;

CREATE FUNCTION wlt.verify_captain_financial_relationship_event() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $relationship$
DECLARE
    prior wlt.captain_financial_relationship_events%ROWTYPE;
    proposer text;
BEGIN
    PERFORM wlt.lock_captain_financial_relationship(NEW.actor_id);
    SELECT * INTO prior FROM wlt.captain_financial_relationship_events
    WHERE actor_id=NEW.actor_id ORDER BY revision DESC LIMIT 1;
    IF NEW.revision <> COALESCE(prior.revision,0)+1
       OR (prior.revision IS NOT NULL AND NEW.recorded_at < prior.recorded_at) THEN
        RAISE EXCEPTION 'stale financial relationship decision' USING ERRCODE='23514';
    END IF;
    IF NEW.action='PROPOSE' THEN
        IF prior.revision IS NOT NULL AND prior.action NOT IN ('END_CAPTAIN','END_FINANCE') THEN
            RAISE EXCEPTION 'financial relationship already open' USING ERRCODE='23514';
        END IF;
    ELSIF prior.revision IS NULL OR NEW.terms_digest<>prior.terms_digest
       OR prior.action IN ('END_CAPTAIN','END_FINANCE')
       OR (NEW.action='ACCEPT' AND prior.action<>'PROPOSE')
       OR (NEW.action='ACTIVATE' AND prior.action<>'ACCEPT') THEN
        RAISE EXCEPTION 'invalid financial relationship transition' USING ERRCODE='23514';
    END IF;
    IF NEW.action='ACTIVATE' THEN
        SELECT performed_by INTO proposer FROM wlt.captain_financial_relationship_events
        WHERE actor_id=NEW.actor_id AND revision=prior.revision-1 AND action='PROPOSE';
        IF NOT FOUND OR proposer=NEW.performed_by THEN
            RAISE EXCEPTION 'independent Finance approval required' USING ERRCODE='23514';
        END IF;
    END IF;
    RETURN NEW;
END;
$relationship$;
REVOKE ALL ON FUNCTION wlt.verify_captain_financial_relationship_event() FROM PUBLIC;
CREATE TRIGGER captain_financial_relationship_transition
BEFORE INSERT ON wlt.captain_financial_relationship_events
FOR EACH ROW EXECUTE FUNCTION wlt.verify_captain_financial_relationship_event();

-- Read the one current activation under the same transaction lock as decisions.
CREATE FUNCTION wlt.current_captain_financial_relationship(beneficiary text)
RETURNS TABLE(revision bigint, standing_version bigint, activated_at timestamptz)
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $active$
BEGIN
    PERFORM wlt.lock_captain_financial_relationship(beneficiary);
    RETURN QUERY
    SELECT latest.revision, consent.dsh_standing_version, latest.recorded_at
    FROM (SELECT e.revision,e.action,e.recorded_at FROM wlt.captain_financial_relationship_events AS e
          WHERE e.actor_id=beneficiary ORDER BY e.revision DESC LIMIT 1) AS latest
    JOIN wlt.captain_financial_relationship_events AS consent
        ON consent.actor_id=beneficiary AND consent.revision=latest.revision-1 AND consent.action='ACCEPT'
    WHERE latest.action='ACTIVATE';
END;
$active$;
REVOKE ALL ON FUNCTION wlt.current_captain_financial_relationship(text) FROM PUBLIC;

-- The immutable intent fixes the operation before any posting or provider
-- inquiry. Its identity is the original funding_id; a reversal keeps the
-- original intent through reverses_funding_id. No second balance.
CREATE TABLE wlt.funding_intents (
    intent_id text PRIMARY KEY CHECK (intent_id ~ '^[a-zA-Z0-9._-]{8,128}$'),
    actor_id text NOT NULL CONSTRAINT funding_intent_actor_domain CHECK (wlt.valid_actor_id(actor_id)),
    purpose text NOT NULL CHECK (purpose IN ('CUSTOMER_BALANCE_FUNDING','CAPTAIN_BALANCE_FUNDING')),
    evidence_kind text NOT NULL CHECK (evidence_kind IN ('SYNTHETIC','PROVIDER')),
    provider_id text NOT NULL CHECK (provider_id ~ '^[a-z0-9-]{1,64}$' AND provider_id <> 'sandbox-reversal'),
    provider_reference text NOT NULL CHECK (char_length(provider_reference) BETWEEN 1 AND 128 AND btrim(provider_reference) = provider_reference),
    amount_yer bigint NOT NULL CHECK (amount_yer > 0),
    currency text NOT NULL DEFAULT 'YER' CHECK (currency = 'YER'),
    recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp()
        CONSTRAINT funding_intent_recorded_at_domain
        CHECK (recorded_at > TIMESTAMPTZ '0001-01-01 00:00:00+00'
           AND recorded_at < TIMESTAMPTZ '10000-01-01 00:00:00+00'),
    relationship_revision bigint,
    CONSTRAINT funding_intent_relationship_scope CHECK (
        (relationship_revision IS NOT NULL) = (purpose='CAPTAIN_BALANCE_FUNDING' AND evidence_kind='PROVIDER')),
    CONSTRAINT funding_intent_relationship_fk FOREIGN KEY (actor_id, relationship_revision)
        REFERENCES wlt.captain_financial_relationship_events(actor_id,revision),
    UNIQUE (provider_id, provider_reference)
);
REVOKE ALL ON wlt.funding_intents FROM PUBLIC;

CREATE TRIGGER funding_intents_immutable
BEFORE UPDATE OR DELETE OR TRUNCATE ON wlt.funding_intents
FOR EACH STATEMENT EXECUTE FUNCTION wlt.reject_funding_rewrite();

CREATE FUNCTION wlt.verify_captain_provider_intent() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $intent_relationship$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM wlt.current_captain_financial_relationship(NEW.actor_id) AS active
        WHERE active.revision=NEW.relationship_revision AND active.activated_at<=NEW.recorded_at
    ) THEN
        RAISE EXCEPTION 'Captain provider intent requires a current activation' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END;
$intent_relationship$;
REVOKE ALL ON FUNCTION wlt.verify_captain_provider_intent() FROM PUBLIC;
CREATE TRIGGER captain_provider_intent_activation
BEFORE INSERT ON wlt.funding_intents
FOR EACH ROW WHEN (NEW.relationship_revision IS NOT NULL)
EXECUTE FUNCTION wlt.verify_captain_provider_intent();

-- A posting must match one complete immutable source fact. Its economic
-- admission includes the evidence kind: a direct synthetic operation never
-- incurs a provider charge, while provider evidence may carry an exact fee.
-- No independent writer or projection may infer a different funding source.
CREATE FUNCTION wlt.verify_funding_intent() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $intent$
DECLARE
    admitted wlt.funding_intents%ROWTYPE;
    expected_purpose text := CASE NEW.beneficiary_role
        WHEN 'customer' THEN 'CUSTOMER_BALANCE_FUNDING'
        WHEN 'captain' THEN 'CAPTAIN_BALANCE_FUNDING'
        ELSE NULL END;
BEGIN
    SELECT * INTO admitted
    FROM wlt.funding_intents
    WHERE intent_id = NEW.funding_id;

    IF NOT FOUND OR (
        admitted.actor_id = NEW.actor_id
        AND admitted.purpose = expected_purpose
        AND admitted.provider_id = NEW.provider_id
        AND admitted.provider_reference = NEW.provider_reference
        AND admitted.amount_yer = NEW.amount_yer
        AND admitted.currency = NEW.currency
        AND admitted.recorded_at <= NEW.posted_at
        AND CASE admitted.evidence_kind
            WHEN 'SYNTHETIC' THEN NEW.provider_fee_yer = 0
            WHEN 'PROVIDER' THEN TRUE
            ELSE FALSE END
    ) IS NOT TRUE THEN
        RAISE EXCEPTION 'Original funding must match its immutable intent and evidence kind' USING ERRCODE = '23514';
    END IF;
    IF admitted.relationship_revision IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1 FROM wlt.current_captain_financial_relationship(NEW.actor_id) AS active
            WHERE active.revision=admitted.relationship_revision AND active.activated_at<=admitted.recorded_at
        ) THEN
            RAISE EXCEPTION 'Captain funding requires the original active financial relationship' USING ERRCODE='23514';
        END IF;
    END IF;
    RETURN NEW;
END;
$intent$;
REVOKE ALL ON FUNCTION wlt.verify_funding_intent() FROM PUBLIC;
CREATE TRIGGER wallet_funding_matches_intent
BEFORE INSERT ON wlt.wallet_funding_journal
FOR EACH ROW WHEN (NEW.reverses_funding_id IS NULL)
EXECUTE FUNCTION wlt.verify_funding_intent();

-- All decisions that consume, release, settle or reverse customer wallet rights
-- acquire the same transaction lock before reading current availability.
CREATE FUNCTION wlt.lock_wallet_rights(p_actor text) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog AS $lock$
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'read committed required for wallet rights' USING ERRCODE = '42501';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('wlt:wallet:' || p_actor, 0));
END;
$lock$;
REVOKE ALL ON FUNCTION wlt.lock_wallet_rights(text) FROM PUBLIC;

-- Generalized immutable monetary effect postings beyond personal funding
-- (e.g., reconciled manual withdrawals and verified order compensations).
-- Each source identity may post at most once; legs balance to exact 0 YER.
CREATE TABLE wlt.wallet_ledger_postings (
    posting_id text PRIMARY KEY CHECK (posting_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    source_kind text NOT NULL CHECK (source_kind IN ('CUSTOMER_MANUAL_WITHDRAWAL', 'ORDER_REFUND_COMPENSATION')),
    source_id text NOT NULL CHECK (source_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    operation_id text NOT NULL UNIQUE CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    actor_id text NOT NULL CONSTRAINT wallet_ledger_posting_actor_domain CHECK (wlt.valid_actor_id(actor_id)),
    beneficiary_role text NOT NULL CONSTRAINT wallet_ledger_posting_role_domain CHECK (beneficiary_role IN ('customer')),
    amount_yer bigint NOT NULL CHECK (amount_yer > 0),
    currency text NOT NULL DEFAULT 'YER' CHECK (currency = 'YER'),
    posted_at timestamptz NOT NULL DEFAULT transaction_timestamp()
        CONSTRAINT wallet_ledger_posting_posted_at_domain
        CHECK (posted_at > TIMESTAMPTZ '0001-01-01 00:00:00+00'
           AND posted_at < TIMESTAMPTZ '10000-01-01 00:00:00+00'),
    UNIQUE (source_kind, source_id)
);
CREATE INDEX wallet_ledger_postings_actor
    ON wlt.wallet_ledger_postings (beneficiary_role, actor_id, posted_at DESC, posting_id DESC);
REVOKE ALL ON wlt.wallet_ledger_postings FROM PUBLIC;
CREATE TRIGGER wallet_ledger_postings_immutable
BEFORE UPDATE OR DELETE OR TRUNCATE ON wlt.wallet_ledger_postings
FOR EACH STATEMENT EXECUTE FUNCTION wlt.reject_funding_rewrite();

-- Single authoritative store for active Customer wallet holds (checkout
-- allocations and approved manual withdrawals) and their immutable resolutions.
CREATE TABLE wlt.customer_wallet_holds (
    hold_kind text NOT NULL CHECK (hold_kind IN ('ORDER_PAYMENT', 'MANUAL_WITHDRAWAL')),
    hold_id text NOT NULL CHECK (hold_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    actor_id text NOT NULL CONSTRAINT customer_wallet_hold_actor_domain CHECK (wlt.valid_actor_id(actor_id)),
    amount_yer bigint NOT NULL CHECK (amount_yer > 0),
    currency text NOT NULL DEFAULT 'YER' CHECK (currency = 'YER'),
    recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
    PRIMARY KEY (hold_kind, hold_id)
);
CREATE INDEX customer_wallet_holds_actor ON wlt.customer_wallet_holds (actor_id);
REVOKE ALL ON wlt.customer_wallet_holds FROM PUBLIC;
CREATE TRIGGER customer_wallet_holds_immutable
BEFORE UPDATE OR DELETE OR TRUNCATE ON wlt.customer_wallet_holds
FOR EACH STATEMENT EXECUTE FUNCTION wlt.reject_funding_rewrite();

CREATE TABLE wlt.customer_wallet_hold_resolutions (
    hold_kind text NOT NULL,
    hold_id text NOT NULL,
    resolution text NOT NULL CHECK (resolution IN ('RELEASED', 'SETTLED')),
    operation_id text NOT NULL UNIQUE CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    posting_id text UNIQUE REFERENCES wlt.wallet_ledger_postings(posting_id),
    recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
    PRIMARY KEY (hold_kind, hold_id),
    FOREIGN KEY (hold_kind, hold_id) REFERENCES wlt.customer_wallet_holds(hold_kind, hold_id),
    CHECK ((resolution = 'SETTLED' AND posting_id IS NOT NULL)
        OR (resolution = 'RELEASED' AND posting_id IS NULL))
);
REVOKE ALL ON wlt.customer_wallet_hold_resolutions FROM PUBLIC;
CREATE TRIGGER customer_wallet_hold_resolutions_immutable
BEFORE UPDATE OR DELETE OR TRUNCATE ON wlt.customer_wallet_hold_resolutions
FOR EACH STATEMENT EXECUTE FUNCTION wlt.reject_funding_rewrite();
