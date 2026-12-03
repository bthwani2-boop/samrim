-- Current read projections and exact gross/net/fee accounting.
DO $isolation$
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR current_user <> 'bthwani_wlt_owner' THEN
        RAISE EXCEPTION 'WLT development migration requires the isolated owner';
    END IF;
END;
$isolation$;

-- One immutable funding fact determines all positive legs, including the
-- exact inverse for a reversal. Customer liability is always the gross credit.
CREATE VIEW wlt.customer_funding_entries AS
SELECT j.funding_id, j.actor_id, entry.account,
       CASE WHEN j.reverses_funding_id IS NULL THEN entry.side
            WHEN entry.side = 'debit' THEN 'credit' ELSE 'debit' END AS side,
       entry.amount_yer, j.currency
FROM wlt.customer_funding_journal j
CROSS JOIN LATERAL (VALUES
    ('funding_clearing'::text, 'debit'::text, j.amount_yer-j.provider_fee_yer),
    ('platform_cash_in_provider_fee_expense', 'debit', j.provider_fee_yer),
    ('customer_wallet_liability', 'credit', j.amount_yer)
) AS entry(account,side,amount_yer)
WHERE entry.amount_yer > 0;

CREATE VIEW wlt.customer_wallet_balances AS
SELECT actor_id, sum(CASE side WHEN 'credit' THEN amount_yer ELSE -amount_yer END) AS balance_yer
FROM wlt.customer_funding_entries WHERE account = 'customer_wallet_liability'
GROUP BY actor_id;

CREATE VIEW wlt.customer_funding_history WITH (security_barrier = true) AS
SELECT actor_id, funding_id, amount_yer, posted_at, reverses_funding_id
FROM wlt.customer_funding_journal;
