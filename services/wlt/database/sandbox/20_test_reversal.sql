-- Isolated sandbox reversal and idempotency.
DO $isolation$
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR current_user <> 'bthwani_wlt_owner' THEN
        RAISE EXCEPTION 'WLT development migration requires the isolated owner';
    END IF;
END;
$isolation$;

-- Only the isolated sandbox command and its grant belong here.
CREATE FUNCTION wlt.reverse_sandbox_customer_funding(reference text, customer text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $reversal$
DECLARE
    original_id text := 'sandbox-' || reference;
    reversal_id text := 'sandbox_reversal-' || reference;
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR session_user <> 'bthwani_wlt_sandbox' THEN
        RAISE EXCEPTION 'sandbox funding is isolated' USING ERRCODE = '42501';
    END IF;
    IF wlt.valid_actor_id(customer) IS NOT TRUE OR reference IS NULL OR reference !~ '^[a-z0-9-]{8,64}$' THEN
        RAISE EXCEPTION 'invalid synthetic reference' USING ERRCODE = '23514';
    END IF;

    INSERT INTO wlt.customer_funding_journal
        (funding_id, actor_id, provider_id, provider_reference, amount_yer, provider_fee_yer, currency, posted_at, reverses_funding_id)
    SELECT reversal_id, actor_id, 'sandbox-reversal', provider_reference, amount_yer, provider_fee_yer, currency,
           GREATEST(clock_timestamp(), posted_at), funding_id
    FROM wlt.customer_funding_journal
    WHERE funding_id = original_id AND provider_id = 'sandbox'
      AND provider_reference = reference AND actor_id = customer
    ON CONFLICT DO NOTHING;
    IF FOUND THEN
        RETURN 'REVERSED';
    END IF;

    IF EXISTS (
        SELECT 1 FROM wlt.customer_funding_journal
        WHERE funding_id = reversal_id AND reverses_funding_id = original_id AND actor_id = customer
    ) THEN
        RETURN 'REPLAYED';
    END IF;
    RETURN 'UNAVAILABLE';
END;
$reversal$;
REVOKE ALL ON FUNCTION wlt.reverse_sandbox_customer_funding(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wlt.reverse_sandbox_customer_funding(text, text) TO bthwani_wlt_sandbox;
