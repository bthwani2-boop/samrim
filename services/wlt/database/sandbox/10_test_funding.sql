-- Isolated sandbox intent and posting; never regular runtime authority.
DO $isolation$
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR current_user <> 'bthwani_wlt_owner' THEN
        RAISE EXCEPTION 'WLT development migration requires the isolated owner';
    END IF;
END;
$isolation$;

-- Identity and DSH are checked by the WLT command boundary. No serving role
-- can execute this isolated relationship writer or read its private history.
CREATE FUNCTION wlt.record_sandbox_captain_financial_relationship(beneficiary text, expected_revision bigint,
    terms text, operation text, decision text, performer text, standing_version bigint)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $relationship$
DECLARE
    prior wlt.captain_financial_relationship_events%ROWTYPE;
    replay wlt.captain_financial_relationship_events%ROWTYPE;
BEGIN
    IF current_database()<>'bthwani_wlt_dev' OR session_user<>'bthwani_wlt_sandbox'
       OR current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'sandbox relationship is isolated' USING ERRCODE='42501';
    END IF;
    IF wlt.valid_actor_id(beneficiary) IS NOT TRUE OR wlt.valid_actor_id(performer) IS NOT TRUE
       OR expected_revision IS NULL OR expected_revision NOT BETWEEN 0 AND 9007199254740990
       OR terms IS NULL OR terms !~ '^[0-9a-f]{64}$'
       OR operation IS NULL OR operation !~ '^[a-zA-Z0-9._-]{8,128}$'
       OR decision IS NULL OR decision NOT IN ('PROPOSE','ACCEPT','ACTIVATE','END_CAPTAIN','END_FINANCE')
       OR (decision IN ('ACCEPT','END_CAPTAIN'))<>(performer=beneficiary)
       OR (decision='ACCEPT')<>(standing_version IS NOT NULL) THEN
        RAISE EXCEPTION 'invalid relationship operation' USING ERRCODE='23514';
    END IF;
    PERFORM wlt.lock_captain_financial_relationship(beneficiary);
    SELECT * INTO replay FROM wlt.captain_financial_relationship_events WHERE operation_id=operation;
    IF FOUND THEN
        IF replay.actor_id=beneficiary AND replay.revision=expected_revision+1 AND replay.terms_digest=terms
           AND replay.action=decision AND replay.performed_by=performer
           AND replay.dsh_standing_version IS NOT DISTINCT FROM standing_version THEN
            RETURN 'REPLAYED';
        END IF;
        RETURN 'CONFLICT';
    END IF;
    SELECT * INTO prior FROM wlt.captain_financial_relationship_events
    WHERE actor_id=beneficiary ORDER BY revision DESC LIMIT 1;
    IF COALESCE(prior.revision,0)<>expected_revision THEN RETURN 'CONFLICT'; END IF;
    INSERT INTO wlt.captain_financial_relationship_events(actor_id,revision,operation_id,action,terms_digest,performed_by,dsh_standing_version)
    VALUES (beneficiary,expected_revision+1,operation,decision,terms,performer,standing_version);
    RETURN 'RECORDED';
END;
$relationship$;
REVOKE ALL ON FUNCTION wlt.record_sandbox_captain_financial_relationship(text,bigint,text,text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wlt.record_sandbox_captain_financial_relationship(text,bigint,text,text,text,text,bigint) TO bthwani_wlt_sandbox;

-- One command owns intent admission and the only sandbox journal insertion.
-- PREPARE_PROVIDER commits an intent without money; POST_PROVIDER requires
-- that exact prior intent. Direct synthetic posting claims and posts atomically.
CREATE FUNCTION wlt.apply_sandbox_wallet_funding(reference text, beneficiary text, whole_yer bigint, fee_yer bigint, funding_role text, action text, standing_version bigint)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $posting$
DECLARE
    original_id text := 'sandbox-' || reference;
    funding_purpose text;
    source_kind text;
    intent wlt.funding_intents%ROWTYPE;
    prior wlt.wallet_funding_journal%ROWTYPE;
    active_revision bigint;
    accepted_standing bigint;
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR session_user <> 'bthwani_wlt_sandbox'
       OR current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'sandbox funding is isolated' USING ERRCODE = '42501';
    END IF;
    IF wlt.valid_actor_id(beneficiary) IS NOT TRUE OR funding_role IS NULL OR funding_role NOT IN ('customer','captain')
       OR reference IS NULL OR reference !~ '^[a-z0-9-]{8,64}$'
       OR whole_yer IS NULL OR whole_yer < 1 OR fee_yer IS NULL OR fee_yer < 0 OR fee_yer > whole_yer
       OR action IS NULL OR action NOT IN ('PREPARE_PROVIDER','POST_PROVIDER','POST_SYNTHETIC')
       OR (action <> 'POST_PROVIDER' AND fee_yer <> 0)
       OR ((action <> 'POST_SYNTHETIC' AND funding_role='captain') <> (standing_version IS NOT NULL)) THEN
        RAISE EXCEPTION 'invalid synthetic funding operation' USING ERRCODE = '23514';
    END IF;
    funding_purpose := CASE funding_role WHEN 'customer' THEN 'CUSTOMER_BALANCE_FUNDING'
                                       ELSE 'CAPTAIN_BALANCE_FUNDING' END;
    source_kind := CASE action WHEN 'POST_SYNTHETIC' THEN 'SYNTHETIC' ELSE 'PROVIDER' END;

    IF action <> 'POST_SYNTHETIC' AND funding_role='captain' THEN
        SELECT active.revision,active.standing_version INTO active_revision,accepted_standing
        FROM wlt.current_captain_financial_relationship(beneficiary) AS active;
        IF NOT FOUND OR accepted_standing IS DISTINCT FROM standing_version THEN RETURN 'CONFLICT'; END IF;
    END IF;

    IF action <> 'POST_PROVIDER' THEN
        INSERT INTO wlt.funding_intents(intent_id, actor_id, purpose, evidence_kind, provider_id, provider_reference, amount_yer, relationship_revision, recorded_at)
        VALUES (original_id, beneficiary, funding_purpose, source_kind, 'sandbox', reference, whole_yer, active_revision, clock_timestamp())
        ON CONFLICT DO NOTHING;
    END IF;
    -- READ COMMITTED sees the committed winner after the unique-key conflict.
    SELECT * INTO intent FROM wlt.funding_intents
    WHERE intent_id = original_id AND provider_id = 'sandbox' AND provider_reference = reference;
    IF NOT FOUND OR intent.actor_id <> beneficiary OR intent.purpose <> funding_purpose
       OR intent.evidence_kind <> source_kind OR intent.amount_yer <> whole_yer OR intent.currency <> 'YER'
       OR intent.relationship_revision IS DISTINCT FROM active_revision THEN
        RETURN 'CONFLICT';
    END IF;
    IF action = 'PREPARE_PROVIDER' THEN
        RETURN 'PREPARED';
    END IF;

    INSERT INTO wlt.wallet_funding_journal(funding_id, actor_id, beneficiary_role, provider_id, provider_reference, amount_yer, provider_fee_yer, posted_at)
    VALUES (original_id, beneficiary, funding_role, 'sandbox', reference, whole_yer, fee_yer, GREATEST(clock_timestamp(), intent.recorded_at))
    ON CONFLICT DO NOTHING;
    IF FOUND THEN
        RETURN 'POSTED';
    END IF;
    SELECT * INTO prior FROM wlt.wallet_funding_journal
    WHERE funding_id = original_id AND provider_id = 'sandbox' AND provider_reference = reference;
    IF FOUND AND prior.actor_id = beneficiary AND prior.beneficiary_role = funding_role
       AND prior.amount_yer = whole_yer AND prior.provider_fee_yer = fee_yer AND prior.currency = 'YER' THEN
        RETURN 'REPLAYED';
    END IF;
    RETURN 'CONFLICT';
END;
$posting$;
REVOKE ALL ON FUNCTION wlt.apply_sandbox_wallet_funding(text, text, bigint, bigint, text, text, bigint) FROM PUBLIC;
GRANT USAGE ON SCHEMA wlt TO bthwani_wlt_sandbox;
GRANT EXECUTE ON FUNCTION wlt.apply_sandbox_wallet_funding(text, text, bigint, bigint, text, text, bigint) TO bthwani_wlt_sandbox;

-- A historical owner read, not a provider inquiry or authority to post.
-- Missing and foreign references are deliberately indistinguishable.
CREATE FUNCTION wlt.read_sandbox_funding_status(p_reference text, p_beneficiary text, p_whole_yer bigint, p_role text, p_kind text)
RETURNS text LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $status$
DECLARE
    result text;
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR session_user <> 'bthwani_wlt_sandbox'
       OR current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'sandbox funding status is isolated' USING ERRCODE = '42501';
    END IF;
    IF wlt.valid_actor_id(p_beneficiary) IS NOT TRUE
       OR p_reference IS NULL OR p_reference !~ '^[a-z0-9-]{8,64}$'
       OR p_whole_yer IS NULL OR p_whole_yer < 1
       OR p_role IS NULL OR p_role NOT IN ('customer','captain')
       OR p_kind IS NULL OR p_kind NOT IN ('SYNTHETIC','PROVIDER') THEN
        RAISE EXCEPTION 'invalid synthetic funding status request' USING ERRCODE = '23514';
    END IF;
    SELECT CASE
        WHEN i.amount_yer <> p_whole_yer OR i.evidence_kind <> p_kind THEN 'CONFLICT'
        WHEN j.funding_id IS NULL THEN 'UNCONFIRMED'
        WHEN reversal.funding_id IS NOT NULL THEN 'REVERSED'
        ELSE 'POSTED'
    END INTO result
    FROM wlt.funding_intents i
    LEFT JOIN wlt.wallet_funding_journal j ON j.funding_id = i.intent_id
    LEFT JOIN wlt.wallet_funding_journal reversal ON reversal.reverses_funding_id = j.funding_id
    WHERE i.intent_id = 'sandbox-' || p_reference AND i.provider_id = 'sandbox'
      AND i.provider_reference = p_reference AND i.actor_id = p_beneficiary
      AND i.purpose = CASE p_role WHEN 'customer' THEN 'CUSTOMER_BALANCE_FUNDING' ELSE 'CAPTAIN_BALANCE_FUNDING' END;
    RETURN COALESCE(result, 'UNAVAILABLE');
END;
$status$;
REVOKE ALL ON FUNCTION wlt.read_sandbox_funding_status(text,text,bigint,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wlt.read_sandbox_funding_status(text,text,bigint,text,text) TO bthwani_wlt_sandbox;
