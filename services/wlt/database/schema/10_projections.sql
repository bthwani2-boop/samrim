-- One role-scoped funding projection, derived solely from immutable facts.
DO $isolation$
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR current_user <> 'bthwani_wlt_owner' THEN
        RAISE EXCEPTION 'WLT development migration requires the isolated owner';
    END IF;
END;
$isolation$;

-- Personal funding is a liability to the beneficiary in the admitted role,
-- never earned income. A single actor may have both Customer and Captain
-- rights; neither wallet may spend or reverse the other's funding.
CREATE VIEW wlt.wallet_funding_entries AS
SELECT j.funding_id, j.actor_id, entry.account,
       CASE WHEN j.reverses_funding_id IS NULL THEN entry.side
            WHEN entry.side = 'debit' THEN 'credit' ELSE 'debit' END AS side,
       entry.amount_yer, j.currency, j.beneficiary_role
FROM wlt.wallet_funding_journal j
CROSS JOIN LATERAL (VALUES
    ('funding_clearing'::text, 'debit'::text, j.amount_yer-j.provider_fee_yer),
    ('platform_cash_in_provider_fee_expense', 'debit', j.provider_fee_yer),
    (CASE j.beneficiary_role WHEN 'customer' THEN 'customer_wallet_liability'
                            WHEN 'captain' THEN 'captain_personal_funding_liability' END,
        'credit', j.amount_yer)
) AS entry(account,side,amount_yer)
WHERE entry.amount_yer > 0;

CREATE VIEW wlt.wallet_funding_balances AS
SELECT beneficiary_role, actor_id,
       sum(CASE side WHEN 'credit' THEN amount_yer ELSE -amount_yer END) AS balance_yer
FROM wlt.wallet_funding_entries
WHERE account IN ('customer_wallet_liability','captain_personal_funding_liability')
GROUP BY beneficiary_role, actor_id;

CREATE VIEW wlt.customer_wallet_balances AS
SELECT actor_id, balance_yer FROM wlt.wallet_funding_balances
WHERE beneficiary_role='customer';

-- Posted personal funding only; not a payout entitlement or spendable COD cover.
-- The complete hold/consumption model is separate.
CREATE VIEW wlt.captain_personal_funding_balances AS
SELECT actor_id, balance_yer FROM wlt.wallet_funding_balances
WHERE beneficiary_role='captain';

CREATE VIEW wlt.customer_funding_history WITH (security_barrier = true) AS
SELECT actor_id, funding_id, amount_yer, posted_at, reverses_funding_id
FROM wlt.wallet_funding_journal
WHERE beneficiary_role='customer';

CREATE VIEW wlt.captain_funding_history WITH (security_barrier = true) AS
SELECT actor_id, funding_id, amount_yer, posted_at, reverses_funding_id
FROM wlt.wallet_funding_journal
WHERE beneficiary_role='captain';
