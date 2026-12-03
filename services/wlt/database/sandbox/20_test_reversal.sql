-- Isolated sandbox reversal and idempotency.
DO $isolation$
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR current_user <> 'bthwani_wlt_owner' THEN
        RAISE EXCEPTION 'WLT development migration requires the isolated owner';
    END IF;
END;
$isolation$;

-- Only the isolated sandbox command and its grant belong here.
CREATE FUNCTION wlt.reverse_sandbox_wallet_funding(reference text, beneficiary text, funding_role text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $reversal$
DECLARE
    original_id text := 'sandbox-' || reference;
    reversal_id text := 'sandbox_reversal-' || reference;
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR session_user <> 'bthwani_wlt_sandbox' THEN
        RAISE EXCEPTION 'sandbox funding is isolated' USING ERRCODE = '42501';
    END IF;
    IF wlt.valid_actor_id(beneficiary) IS NOT TRUE OR funding_role IS NULL OR funding_role NOT IN ('customer','captain') OR reference IS NULL OR reference !~ '^[a-z0-9-]{8,64}$' THEN
        RAISE EXCEPTION 'invalid synthetic reference' USING ERRCODE = '23514';
    END IF;

    INSERT INTO wlt.wallet_funding_journal
        (funding_id, actor_id, beneficiary_role, provider_id, provider_reference, amount_yer, provider_fee_yer, currency, posted_at, reverses_funding_id)
    SELECT reversal_id, actor_id, beneficiary_role, 'sandbox-reversal', provider_reference, amount_yer, provider_fee_yer, currency,
           GREATEST(clock_timestamp(), posted_at), funding_id
    FROM wlt.wallet_funding_journal
    WHERE funding_id = original_id AND provider_id = 'sandbox'
      AND provider_reference = reference AND actor_id = beneficiary AND beneficiary_role = funding_role
    ON CONFLICT DO NOTHING;
    IF FOUND THEN
        RETURN 'REVERSED';
    END IF;

    IF EXISTS (
        SELECT 1 FROM wlt.wallet_funding_journal
        WHERE funding_id = reversal_id AND reverses_funding_id = original_id AND actor_id = beneficiary AND beneficiary_role = funding_role
    ) THEN
        RETURN 'REPLAYED';
    END IF;
    RETURN 'UNAVAILABLE';
END;
$reversal$;
REVOKE ALL ON FUNCTION wlt.reverse_sandbox_wallet_funding(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wlt.reverse_sandbox_wallet_funding(text, text, text) TO bthwani_wlt_sandbox;
