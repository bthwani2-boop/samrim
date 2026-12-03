-- Isolated sandbox posting, never regular runtime authority.
DO $isolation$
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR current_user <> 'bthwani_wlt_owner' THEN
        RAISE EXCEPTION 'WLT development migration requires the isolated owner';
    END IF;
END;
$isolation$;

CREATE FUNCTION wlt.post_sandbox_wallet_funding(reference text, beneficiary text, whole_yer bigint, fee_yer bigint, funding_role text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $posting$
DECLARE
    prior wlt.wallet_funding_journal%ROWTYPE;
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR session_user <> 'bthwani_wlt_sandbox' THEN
        RAISE EXCEPTION 'sandbox funding is isolated' USING ERRCODE = '42501';
    END IF;
    IF wlt.valid_actor_id(beneficiary) IS NOT TRUE OR funding_role IS NULL OR funding_role NOT IN ('customer','captain') OR reference IS NULL OR reference !~ '^[a-z0-9-]{8,64}$'
       OR whole_yer IS NULL OR whole_yer < 1 OR fee_yer IS NULL OR fee_yer < 0 OR fee_yer > whole_yer THEN
        RAISE EXCEPTION 'invalid synthetic posting' USING ERRCODE = '23514';
    END IF;

    INSERT INTO wlt.wallet_funding_journal (funding_id, actor_id, beneficiary_role, provider_id, provider_reference, amount_yer, provider_fee_yer)
    VALUES ('sandbox-' || reference, beneficiary, funding_role, 'sandbox', reference, whole_yer, fee_yer)
    ON CONFLICT DO NOTHING;
    IF FOUND THEN
        RETURN 'POSTED';
    END IF;

    SELECT * INTO prior FROM wlt.wallet_funding_journal
    WHERE funding_id = 'sandbox-' || reference AND provider_id = 'sandbox' AND provider_reference = reference;
    IF FOUND AND prior.actor_id = beneficiary AND prior.beneficiary_role = funding_role AND prior.amount_yer = whole_yer AND prior.provider_fee_yer = fee_yer THEN
        RETURN 'REPLAYED';
    END IF;
    RETURN 'CONFLICT';
END;
$posting$;
REVOKE ALL ON FUNCTION wlt.post_sandbox_wallet_funding(text, text, bigint, bigint, text) FROM PUBLIC;
GRANT USAGE ON SCHEMA wlt TO bthwani_wlt_sandbox;
GRANT EXECUTE ON FUNCTION wlt.post_sandbox_wallet_funding(text, text, bigint, bigint, text) TO bthwani_wlt_sandbox;
