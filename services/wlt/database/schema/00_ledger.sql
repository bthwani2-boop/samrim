-- Fresh isolated WLT ledger baseline. No retained database upgrades.
DO $isolation$
BEGIN
    IF current_database() <> 'bthwani_wlt_test' OR current_user <> 'bthwani_wlt_owner' THEN
        RAISE EXCEPTION 'WLT development migration requires the isolated owner';
    END IF;
END;
$isolation$;

CREATE SCHEMA wlt;
REVOKE ALL ON SCHEMA wlt FROM PUBLIC;

-- One row fixes both legs of a posted Customer funding journal to one amount.
-- The funding operation and the external evidence each identify at most one row.
CREATE TABLE wlt.customer_funding_journal (
    funding_id text PRIMARY KEY CHECK (funding_id ~ '^[a-zA-Z0-9._-]{8,128}$'),
    actor_id text NOT NULL CHECK (char_length(actor_id) BETWEEN 1 AND 128 AND btrim(actor_id) = actor_id),
    provider_id text NOT NULL CHECK (provider_id ~ '^[a-z0-9-]{1,64}$'),
    provider_reference text NOT NULL CHECK (char_length(provider_reference) BETWEEN 1 AND 128 AND btrim(provider_reference) = provider_reference),
    amount_yer bigint NOT NULL CHECK (amount_yer > 0),
    currency text NOT NULL DEFAULT 'YER' CHECK (currency = 'YER'),
    posted_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
    reverses_funding_id text UNIQUE REFERENCES wlt.customer_funding_journal(funding_id),
    UNIQUE (provider_id, provider_reference),
    -- The immutable instant must be readable by the canonical UTC funding API.
    -- PostgreSQL stores microseconds; the open bounds also exclude infinities.
    CONSTRAINT customer_funding_posted_at_domain
        CHECK (posted_at > TIMESTAMPTZ '0001-01-01 00:00:00+00'
           AND posted_at < TIMESTAMPTZ '10000-01-01 00:00:00+00'),
    CONSTRAINT customer_funding_reversal_provider
        CHECK ((reverses_funding_id IS NOT NULL) = (provider_id = 'sandbox-reversal'))
);
CREATE INDEX customer_funding_actor ON wlt.customer_funding_journal (actor_id);

CREATE FUNCTION wlt.reject_funding_rewrite() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $immutable$
BEGIN
    RAISE EXCEPTION 'Posted WLT journals are immutable' USING ERRCODE = '23514';
END;
$immutable$;
REVOKE ALL ON FUNCTION wlt.reject_funding_rewrite() FROM PUBLIC;
CREATE TRIGGER customer_funding_immutable
BEFORE UPDATE OR DELETE OR TRUNCATE ON wlt.customer_funding_journal
FOR EACH STATEMENT EXECUTE FUNCTION wlt.reject_funding_rewrite();


CREATE INDEX customer_funding_history_page_idx
    ON wlt.customer_funding_journal (actor_id, posted_at DESC, funding_id DESC);

-- Journal integrity is part of the core owner, regardless of sandbox installation.
CREATE FUNCTION wlt.verify_funding_reversal() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $verification$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM wlt.customer_funding_journal AS original
        WHERE original.funding_id = NEW.reverses_funding_id
          AND original.provider_id = 'sandbox'
          AND original.provider_reference = NEW.provider_reference
          AND original.actor_id = NEW.actor_id
          AND original.amount_yer = NEW.amount_yer
          AND original.currency = NEW.currency
          AND original.posted_at <= NEW.posted_at
    ) THEN
        RAISE EXCEPTION 'Reversal must match the original sandbox posting' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$verification$;
REVOKE ALL ON FUNCTION wlt.verify_funding_reversal() FROM PUBLIC;
CREATE TRIGGER customer_funding_reversal_matches_original
BEFORE INSERT ON wlt.customer_funding_journal
FOR EACH ROW WHEN (NEW.reverses_funding_id IS NOT NULL)
EXECUTE FUNCTION wlt.verify_funding_reversal();
