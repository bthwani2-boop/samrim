-- Fresh isolated WLT ledger baseline. No retained database upgrades.
DO $isolation$
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR current_user <> 'bthwani_wlt_owner' THEN
        RAISE EXCEPTION 'WLT development migration requires the isolated owner';
    END IF;
END;
$isolation$;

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
    UNIQUE (provider_id, provider_reference)
);
REVOKE ALL ON wlt.funding_intents FROM PUBLIC;

CREATE TRIGGER funding_intents_immutable
BEFORE UPDATE OR DELETE OR TRUNCATE ON wlt.funding_intents
FOR EACH STATEMENT EXECUTE FUNCTION wlt.reject_funding_rewrite();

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
    RETURN NEW;
END;
$intent$;
REVOKE ALL ON FUNCTION wlt.verify_funding_intent() FROM PUBLIC;
CREATE TRIGGER wallet_funding_matches_intent
BEFORE INSERT ON wlt.wallet_funding_journal
FOR EACH ROW WHEN (NEW.reverses_funding_id IS NULL)
EXECUTE FUNCTION wlt.verify_funding_intent();
