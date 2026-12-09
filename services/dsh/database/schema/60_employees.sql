-- Fresh, disposable DSH schema. Owner: company and Merchant employee records.
-- __SCHEMA__ requires a validated isolated test schema; never overlay retained data.
CREATE TABLE __SCHEMA__.employees (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    employer_kind text NOT NULL CHECK (employer_kind IN ('COMPANY', 'MERCHANT')),
    employer_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(employer_id)),
    display_name text NOT NULL CHECK (char_length(btrim(display_name)) BETWEEN 1 AND 120),
    department text NOT NULL CHECK (char_length(btrim(department)) BETWEEN 1 AND 80),
    job_title text NOT NULL CHECK (char_length(btrim(job_title)) BETWEEN 1 AND 80),
    start_date date NOT NULL,
    end_date date CHECK (end_date >= start_date),
    profile_version bigint NOT NULL DEFAULT 1 CHECK (profile_version BETWEEN 1 AND 9007199254740991),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (employer_kind, employer_id, id)
);

CREATE TABLE __SCHEMA__.employee_registration_audit (
    employer_kind text NOT NULL,
    employer_id text NOT NULL,
    employee_id uuid NOT NULL,
    acting_actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(acting_actor_id)),
    operation_id uuid NOT NULL,
    request_hash bytea NOT NULL CHECK (octet_length(request_hash) = 32),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (employer_kind, employer_id, acting_actor_id, operation_id),
    UNIQUE (employee_id),
    FOREIGN KEY (employer_kind, employer_id, employee_id)
        REFERENCES __SCHEMA__.employees(employer_kind, employer_id, id) ON DELETE RESTRICT
);

-- Registration and its immutable evidence are one durable fact. The existing
-- audit foreign key binds the employer; its unique employee ID permits exactly
-- one event. Check the reverse reference at commit so the owner can insert
-- the employee, then its audit, within the same transaction.
ALTER TABLE __SCHEMA__.employees
ADD CONSTRAINT employee_requires_registration_audit
FOREIGN KEY (id) REFERENCES __SCHEMA__.employee_registration_audit(employee_id)
DEFERRABLE INITIALLY DEFERRED;

CREATE TRIGGER trg_employee_registration_audit_immutable
BEFORE UPDATE OR DELETE ON __SCHEMA__.employee_registration_audit
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();

CREATE TRIGGER trg_employee_registration_audit_no_truncate
BEFORE TRUNCATE ON __SCHEMA__.employee_registration_audit
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();

-- A profile correction has exactly one immutable event for its resulting
-- version. Employment dates, employer, Identity and financial facts are not
-- part of this command. The row lock and exact version serialize changes.
CREATE TABLE __SCHEMA__.employee_profile_changes (
    employer_kind text NOT NULL,
    employer_id text NOT NULL,
    employee_id uuid NOT NULL,
    version bigint NOT NULL CHECK (version BETWEEN 2 AND 9007199254740991),
    acting_actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(acting_actor_id)),
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 240),
    old_display_name text NOT NULL CHECK (char_length(btrim(old_display_name)) BETWEEN 1 AND 120),
    old_department text NOT NULL CHECK (char_length(btrim(old_department)) BETWEEN 1 AND 80),
    old_job_title text NOT NULL CHECK (char_length(btrim(old_job_title)) BETWEEN 1 AND 80),
    new_display_name text NOT NULL CHECK (char_length(btrim(new_display_name)) BETWEEN 1 AND 120),
    new_department text NOT NULL CHECK (char_length(btrim(new_department)) BETWEEN 1 AND 80),
    new_job_title text NOT NULL CHECK (char_length(btrim(new_job_title)) BETWEEN 1 AND 80),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (employer_kind, employer_id, employee_id, version),
    FOREIGN KEY (employer_kind, employer_id, employee_id)
        REFERENCES __SCHEMA__.employees(employer_kind, employer_id, id) ON DELETE RESTRICT,
    CHECK (ROW(old_display_name,old_department,old_job_title) IS DISTINCT FROM
           ROW(new_display_name,new_department,new_job_title))
);

CREATE TRIGGER trg_employee_profile_changes_immutable
BEFORE UPDATE OR DELETE ON __SCHEMA__.employee_profile_changes
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();

CREATE TRIGGER trg_employee_profile_changes_no_truncate
BEFORE TRUNCATE ON __SCHEMA__.employee_profile_changes
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();

-- Even a serving writer must commit the matching before/after event with
-- the exact one-step version transition. Audit-only inserts cannot invent
-- a new version, and updates cannot skip or erase the history.
CREATE FUNCTION __SCHEMA__.require_employee_profile_event() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $profile$
BEGIN
    IF ROW(OLD.display_name,OLD.department,OLD.job_title,OLD.profile_version)
       IS NOT DISTINCT FROM ROW(NEW.display_name,NEW.department,NEW.job_title,NEW.profile_version) THEN
        RETURN NEW;
    END IF;
    IF NEW.profile_version <> OLD.profile_version + 1
        OR ROW(OLD.display_name,OLD.department,OLD.job_title)
           IS NOT DISTINCT FROM ROW(NEW.display_name,NEW.department,NEW.job_title)
        OR NOT EXISTS (
            SELECT 1 FROM __SCHEMA__.employee_profile_changes c
            WHERE c.employer_kind=NEW.employer_kind AND c.employer_id=NEW.employer_id
                AND c.employee_id=NEW.id AND c.version=NEW.profile_version
                AND ROW(c.old_display_name,c.old_department,c.old_job_title)
                    IS NOT DISTINCT FROM ROW(OLD.display_name,OLD.department,OLD.job_title)
                AND ROW(c.new_display_name,c.new_department,c.new_job_title)
                    IS NOT DISTINCT FROM ROW(NEW.display_name,NEW.department,NEW.job_title)
        ) THEN
        RAISE EXCEPTION 'employee profile version requires matching immutable event' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END;
$profile$;
REVOKE ALL ON FUNCTION __SCHEMA__.require_employee_profile_event() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER trg_employee_profile_requires_event
AFTER UPDATE ON __SCHEMA__.employees DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.require_employee_profile_event();

CREATE FUNCTION __SCHEMA__.require_employee_profile_snapshot() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $snapshot$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM __SCHEMA__.employees e
        WHERE e.employer_kind=NEW.employer_kind AND e.employer_id=NEW.employer_id
            AND e.id=NEW.employee_id AND e.profile_version=NEW.version
            AND ROW(e.display_name,e.department,e.job_title)
                IS NOT DISTINCT FROM ROW(NEW.new_display_name,NEW.new_department,NEW.new_job_title)
    ) THEN
        RAISE EXCEPTION 'employee profile event requires its committed snapshot' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END;
$snapshot$;
REVOKE ALL ON FUNCTION __SCHEMA__.require_employee_profile_snapshot() FROM PUBLIC;
CREATE TRIGGER trg_employee_profile_event_snapshot
BEFORE INSERT ON __SCHEMA__.employee_profile_changes
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.require_employee_profile_snapshot();
