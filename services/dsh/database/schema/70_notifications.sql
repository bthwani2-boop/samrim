-- Isolated fresh DSH baseline: recipient notification intent and read state.
-- Captain review audit is the committed source, never a provider receipt.
CREATE TABLE __SCHEMA__.actor_notifications (
    recipient_actor_id text NOT NULL CHECK (
        octet_length(convert_to(recipient_actor_id,'UTF8')) BETWEEN 1 AND 128
        AND recipient_actor_id COLLATE "C" !~ U&'[\0001-\001F\007F-\009F]'
        AND recipient_actor_id COLLATE "C" = btrim(recipient_actor_id,U&'\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000') COLLATE "C"
    ),
    event_id text NOT NULL CHECK (event_id ~ '^captain-standing-[1-9][0-9]{0,18}$'),
    kind text NOT NULL CHECK (kind IN ('CAPTAIN_STANDING_APPROVED','CAPTAIN_STANDING_SUSPENDED','CAPTAIN_STANDING_REVOKED')),
    occurred_at timestamptz NOT NULL CHECK (occurred_at >= TIMESTAMPTZ '0001-01-01 00:00:00+00' AND occurred_at < TIMESTAMPTZ '10000-01-01 00:00:00+00'),
    read_at timestamptz CHECK (read_at >= occurred_at),
    PRIMARY KEY (recipient_actor_id, event_id)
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
