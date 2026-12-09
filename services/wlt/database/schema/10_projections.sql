-- Canonical role-scoped ledger and availability projections, derived solely
-- from immutable WLT facts.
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

-- Complete balanced double-entry ledger legs across funding and generalized
-- monetary effect postings (withdrawals and compensations).
CREATE VIEW wlt.wallet_ledger_entries AS
SELECT e.funding_id AS posting_id, 'FUNDING'::text AS source_kind, e.funding_id AS source_id,
       e.actor_id, e.account, e.side, e.amount_yer, e.currency, e.beneficiary_role
FROM wlt.wallet_funding_entries e
UNION ALL
SELECT p.posting_id, p.source_kind, p.source_id, p.actor_id, entry.account, entry.side,
       p.amount_yer, p.currency, p.beneficiary_role
FROM wlt.wallet_ledger_postings p
CROSS JOIN LATERAL (VALUES
    (CASE p.source_kind
         WHEN 'CUSTOMER_MANUAL_WITHDRAWAL' THEN 'customer_wallet_liability'::text
         WHEN 'ORDER_REFUND_COMPENSATION' THEN 'platform_order_compensation_expense'::text
     END, 'debit'::text),
    (CASE p.source_kind
         WHEN 'CUSTOMER_MANUAL_WITHDRAWAL' THEN 'manual_withdrawal_clearing'::text
         WHEN 'ORDER_REFUND_COMPENSATION' THEN 'customer_wallet_liability'::text
     END, 'credit'::text)
) AS entry(account, side);

CREATE VIEW wlt.wallet_funding_balances AS
SELECT beneficiary_role, actor_id,
       sum(CASE side WHEN 'credit' THEN amount_yer ELSE -amount_yer END) AS balance_yer
FROM wlt.wallet_funding_entries
WHERE account IN ('customer_wallet_liability','captain_personal_funding_liability')
GROUP BY beneficiary_role, actor_id;

-- Posted Customer wallet liability balance from all immutable balanced entries
-- (funding, reversals, reconciled manual withdrawals and verified compensations).
CREATE VIEW wlt.customer_wallet_balances AS
SELECT actor_id,
       sum(CASE side WHEN 'credit' THEN amount_yer ELSE -amount_yer END) AS balance_yer
FROM wlt.wallet_ledger_entries
WHERE beneficiary_role = 'customer' AND account = 'customer_wallet_liability'
GROUP BY actor_id;

-- Derive Customer spendable availability once from posted liability and every
-- unresolved Customer wallet hold (checkout allocations and manual withdrawals).
CREATE VIEW wlt.customer_wallet_availability WITH (security_barrier = true) AS
SELECT b.actor_id, b.balance_yer,
       b.balance_yer - COALESCE((
           SELECT sum(h.amount_yer)
           FROM wlt.customer_wallet_holds h
           WHERE h.actor_id = b.actor_id
             AND NOT EXISTS (
                 SELECT 1 FROM wlt.customer_wallet_hold_resolutions r
                 WHERE r.hold_kind = h.hold_kind AND r.hold_id = h.hold_id
             )
       ), 0) AS available_yer
FROM wlt.customer_wallet_balances b;
REVOKE ALL ON wlt.customer_wallet_availability FROM PUBLIC;
GRANT SELECT ON wlt.customer_wallet_availability TO bthwani_wlt_runtime;

CREATE FUNCTION wlt.available_customer_wallet_yer(p_actor text) RETURNS numeric
LANGUAGE sql STABLE SET search_path = pg_catalog AS $available$
    SELECT COALESCE((SELECT available_yer FROM wlt.customer_wallet_availability WHERE actor_id = p_actor), 0);
$available$;
REVOKE ALL ON FUNCTION wlt.available_customer_wallet_yer(text) FROM PUBLIC;

-- Compatibility alias for existing checkout/reversal callers.
CREATE FUNCTION wlt.available_order_wallet_yer(p_actor text) RETURNS numeric
LANGUAGE sql STABLE SET search_path = pg_catalog AS $available$
    SELECT wlt.available_customer_wallet_yer(p_actor);
$available$;
REVOKE ALL ON FUNCTION wlt.available_order_wallet_yer(text) FROM PUBLIC;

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
