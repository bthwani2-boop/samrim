-- Isolated fresh DSH baseline: recipient notification intent and read state.
-- Domain transitions are committed sources, never provider receipts.
CREATE TABLE __SCHEMA__.actor_notifications (
    recipient_actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(recipient_actor_id)),
    event_id text NOT NULL,
    kind text NOT NULL,
    occurred_at timestamptz NOT NULL CHECK (occurred_at >= TIMESTAMPTZ '0001-01-01 00:00:00+00' AND occurred_at < TIMESTAMPTZ '10000-01-01 00:00:00+00'),
    read_at timestamptz CHECK (read_at >= occurred_at),
    PRIMARY KEY (recipient_actor_id, event_id),
    CHECK (
        (kind = 'ORDER_READY' AND event_id ~ '^order-ready-[a-f0-9]{32}$') OR
        (kind IN ('CAPTAIN_STANDING_APPROVED','CAPTAIN_STANDING_SUSPENDED','CAPTAIN_STANDING_REVOKED')
            AND event_id ~ '^captain-standing-[1-9][0-9]{0,18}$')
    )
);
CREATE INDEX actor_notification_page ON __SCHEMA__.actor_notifications
    (recipient_actor_id, occurred_at DESC, event_id COLLATE "C" DESC);
CREATE INDEX actor_notification_unread ON __SCHEMA__.actor_notifications
    (recipient_actor_id) WHERE read_at IS NULL;

-- The intent is created in the audit's original transaction. No delivery
-- provider or second business writer participates. Replay never reinserts audit.
CREATE FUNCTION __SCHEMA__.project_captain_notification() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $intent$
BEGIN
    INSERT INTO __SCHEMA__.actor_notifications(recipient_actor_id,event_id,kind,occurred_at)
        VALUES (NEW.actor_id,'captain-standing-'||NEW.version::text,
            'CAPTAIN_STANDING_'||NEW.new_status,NEW.changed_at);
    RETURN NEW;
END;
$intent$;
REVOKE ALL ON FUNCTION __SCHEMA__.project_captain_notification() FROM PUBLIC;
CREATE TRIGGER project_captain_notification AFTER INSERT ON __SCHEMA__.captain_standing_audit
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.project_captain_notification();

-- Intent and first acknowledgement are immutable; repeated acknowledgement
-- is a read, not a new write. Retention/migration needs separate authority.
CREATE FUNCTION __SCHEMA__.guard_notification_receipt() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $receipt$
BEGIN
    IF ROW(OLD.recipient_actor_id,OLD.event_id,OLD.kind,OLD.occurred_at)
        IS DISTINCT FROM ROW(NEW.recipient_actor_id,NEW.event_id,NEW.kind,NEW.occurred_at)
        OR OLD.read_at IS NOT NULL OR NEW.read_at IS NULL THEN
        RAISE EXCEPTION 'notification intent or receipt is immutable' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END;
$receipt$;
REVOKE ALL ON FUNCTION __SCHEMA__.guard_notification_receipt() FROM PUBLIC;
CREATE TRIGGER notification_receipt_once BEFORE UPDATE ON __SCHEMA__.actor_notifications
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.guard_notification_receipt();
CREATE TRIGGER notification_intent_no_delete BEFORE DELETE ON __SCHEMA__.actor_notifications
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER notification_intent_no_truncate BEFORE TRUNCATE ON __SCHEMA__.actor_notifications
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();

-- Actor- and role-bound remote push device registrations (Expo / FCM V1).
-- Active tokens are unique globally across actors to prevent cross-account
-- leakage after device handoff or account switching.
CREATE TABLE __SCHEMA__.actor_push_devices (
    actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(actor_id)),
    actor_role text NOT NULL CHECK (actor_role IN ('customer', 'merchant', 'captain')),
    device_id text NOT NULL CHECK (device_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    platform text NOT NULL CHECK (platform IN ('android', 'ios')),
    provider text NOT NULL CHECK (provider IN ('expo', 'fcm')),
    push_token text NOT NULL CHECK (
        char_length(push_token) BETWEEN 16 AND 512
        AND push_token = btrim(push_token)
        AND push_token !~ '[[:cntrl:]]'
    ),
    registered_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
    revoked_at timestamptz CHECK (revoked_at IS NULL OR revoked_at >= registered_at),
    PRIMARY KEY (actor_id, actor_role, device_id)
);
CREATE UNIQUE INDEX actor_push_devices_active_token
    ON __SCHEMA__.actor_push_devices (provider, push_token)
    WHERE revoked_at IS NULL;
CREATE INDEX actor_push_devices_active_actor
    ON __SCHEMA__.actor_push_devices (actor_id, actor_role)
    WHERE revoked_at IS NULL;
