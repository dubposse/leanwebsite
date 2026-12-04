-- Durable Social Audio cleanup state. This migration is additive and is not run automatically.

ALTER TABLE social_audio_draft_storage
  ADD COLUMN cleanup_operation_id uuid,
  ADD COLUMN cleanup_until timestamptz,
  ADD COLUMN cleanup_started_at timestamptz,
  ADD COLUMN cleanup_completed_at timestamptz,
  ADD COLUMN cleanup_check_after timestamptz,
  ADD CONSTRAINT social_audio_draft_cleanup_lease_consistent CHECK (
    (cleanup_operation_id IS NULL) = (cleanup_until IS NULL)
  );
-- statement-breakpoint

ALTER TABLE social_audio_draft_cleanup
  ADD COLUMN attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  ADD COLUMN last_attempt_at timestamptz,
  ADD COLUMN last_error_code text CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,64}$');
-- statement-breakpoint

CREATE TABLE social_audio_cleanup_jobs (
  job_id boolean PRIMARY KEY DEFAULT true CHECK (job_id = true),
  lease_token uuid,
  lease_until timestamptz,
  draft_cursor text,
  order_cursor text,
  draft_retention_cursor uuid,
  order_retention_cursor uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((lease_token IS NULL) = (lease_until IS NULL))
);
-- statement-breakpoint

INSERT INTO social_audio_cleanup_jobs (job_id) VALUES (true);
-- statement-breakpoint

CREATE TABLE social_audio_cleanup_tombstones (
  draft_id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  last_scanned_at timestamptz,
  last_list_cursor text
);
-- statement-breakpoint

CREATE INDEX social_audio_cleanup_tombstones_expires_idx
  ON social_audio_cleanup_tombstones (expires_at, last_scanned_at);
-- statement-breakpoint

CREATE TABLE social_audio_cleanup_objects (
  object_key text PRIMARY KEY,
  draft_id uuid NOT NULL,
  order_id uuid REFERENCES orders (id) ON DELETE RESTRICT,
  cleanup_operation_id uuid,
  category text NOT NULL CHECK (category IN ('draft', 'snapshot')),
  reason text NOT NULL CHECK (reason IN (
    'paid_draft', 'expired_draft', 'paid_snapshot_retention', 'terminal_order_snapshot', 'orphan'
  )),
  eligible_after timestamptz NOT NULL,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_attempt_at timestamptz,
  last_error_code text CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,64}$'),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  deletion_started_at timestamptz,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (category = 'draft' AND order_id IS NULL
      AND (object_key = 'drafts/' || draft_id::text || '/content'
        OR object_key ~ ('^drafts/' || draft_id::text || '/content-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')))
    OR
    (category = 'snapshot' AND order_id IS NOT NULL
      AND object_key = 'orders/' || order_id::text || '/snapshot')
  )
);
-- statement-breakpoint

CREATE INDEX social_audio_cleanup_objects_due_idx
  ON social_audio_cleanup_objects (next_attempt_at, eligible_after, created_at)
  WHERE deleted_at IS NULL;
-- statement-breakpoint

CREATE INDEX social_audio_cleanup_objects_draft_idx
  ON social_audio_cleanup_objects (draft_id, deleted_at);
-- statement-breakpoint

CREATE TABLE social_audio_snapshot_read_leases (
  lease_id uuid PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders (id) ON DELETE RESTRICT,
  draft_id uuid NOT NULL REFERENCES drafts (id) ON DELETE RESTRICT,
  lease_until timestamptz NOT NULL
);
-- statement-breakpoint

CREATE INDEX social_audio_snapshot_read_leases_until_idx
  ON social_audio_snapshot_read_leases (lease_until);
-- statement-breakpoint

CREATE FUNCTION social_audio_cleanup_object_validate() RETURNS trigger AS $$
DECLARE
  linked_builder_slug text;
  linked_order_draft_id uuid;
  linked_package_code text;
BEGIN
  SELECT b.slug INTO linked_builder_slug
    FROM drafts d JOIN builders b ON b.id = d.builder_id
    WHERE d.id = NEW.draft_id;
  IF linked_builder_slug IS DISTINCT FROM 'social-audio'
    AND NOT EXISTS (
      SELECT 1 FROM social_audio_cleanup_tombstones t WHERE t.draft_id = NEW.draft_id
    ) THEN
    RAISE EXCEPTION 'cleanup object requires a Social Audio draft'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.category = 'snapshot' THEN
    SELECT draft_id, package_code INTO linked_order_draft_id, linked_package_code
      FROM orders WHERE id = NEW.order_id;
    IF linked_order_draft_id IS DISTINCT FROM NEW.draft_id
      OR linked_package_code IS DISTINCT FROM 'social-audio' THEN
      RAISE EXCEPTION 'cleanup snapshot requires its matching Social Audio order'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
-- statement-breakpoint

CREATE TRIGGER social_audio_cleanup_object_validate
  BEFORE INSERT OR UPDATE ON social_audio_cleanup_objects
  FOR EACH ROW EXECUTE FUNCTION social_audio_cleanup_object_validate();
-- statement-breakpoint

CREATE FUNCTION social_audio_snapshot_read_lease_validate() RETURNS trigger AS $$
DECLARE
  linked_draft_id uuid;
  linked_package_code text;
  linked_builder_slug text;
BEGIN
  SELECT o.draft_id, o.package_code, b.slug
    INTO linked_draft_id, linked_package_code, linked_builder_slug
    FROM orders o JOIN drafts d ON d.id = o.draft_id
      JOIN builders b ON b.id = d.builder_id
    WHERE o.id = NEW.order_id;
  IF linked_draft_id IS DISTINCT FROM NEW.draft_id
    OR linked_package_code IS DISTINCT FROM 'social-audio'
    OR linked_builder_slug IS DISTINCT FROM 'social-audio' THEN
    RAISE EXCEPTION 'snapshot lease requires a matching Social Audio order'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
-- statement-breakpoint

CREATE TRIGGER social_audio_snapshot_read_lease_validate
  BEFORE INSERT OR UPDATE ON social_audio_snapshot_read_leases
  FOR EACH ROW EXECUTE FUNCTION social_audio_snapshot_read_lease_validate();
-- statement-breakpoint

CREATE OR REPLACE FUNCTION social_audio_draft_key_write_guard() RETURNS trigger AS $$
DECLARE
  linked_builder_slug text;
  cleanup_started timestamptz;
BEGIN
  IF NEW.storage_key IS NOT DISTINCT FROM OLD.storage_key THEN
    RETURN NEW;
  END IF;

  SELECT slug INTO linked_builder_slug FROM builders WHERE id = OLD.builder_id;
  IF linked_builder_slug = 'social-audio' THEN
    SELECT cleanup_started_at INTO cleanup_started
      FROM social_audio_draft_storage WHERE draft_id = OLD.id;
    IF cleanup_started IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM social_audio_draft_storage s
      WHERE s.draft_id = OLD.id
        AND s.pending_storage_key = NEW.storage_key
        AND s.pending_expected_storage_key IS NOT DISTINCT FROM OLD.storage_key
        AND s.pending_until > clock_timestamp()
    ) THEN
      RAISE EXCEPTION 'Social Audio storage key requires a current save reservation'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
-- statement-breakpoint

CREATE FUNCTION social_audio_order_cleanup_guard() RETURNS trigger AS $$
DECLARE
  linked_builder_slug text;
  cleanup_started timestamptz;
  cleanup_completed timestamptz;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.package_code IS DISTINCT FROM 'social-audio' THEN
      RETURN NEW;
    END IF;

    SELECT b.slug INTO linked_builder_slug
      FROM drafts d JOIN builders b ON b.id = d.builder_id
      WHERE d.id = NEW.draft_id FOR KEY SHARE OF d;
    SELECT cleanup_started_at, cleanup_completed_at
      INTO cleanup_started, cleanup_completed
      FROM social_audio_draft_storage WHERE draft_id = NEW.draft_id;
    IF linked_builder_slug = 'social-audio'
      AND (cleanup_started IS NOT NULL OR cleanup_completed IS NOT NULL) THEN
      RAISE EXCEPTION 'Social Audio order is unavailable after draft cleanup begins'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status IS NOT DISTINCT FROM OLD.status
    AND NEW.package_code IS NOT DISTINCT FROM OLD.package_code
    AND NEW.draft_id IS NOT DISTINCT FROM OLD.draft_id
    AND NEW.stripe_checkout_session_id IS NOT DISTINCT FROM OLD.stripe_checkout_session_id
    AND NEW.snapshot_key IS NOT DISTINCT FROM OLD.snapshot_key THEN
    RETURN NEW;
  END IF;

  IF NEW.package_code IS DISTINCT FROM 'social-audio'
    AND OLD.package_code IS DISTINCT FROM 'social-audio' THEN
    RETURN NEW;
  END IF;

  SELECT b.slug INTO linked_builder_slug
    FROM drafts d JOIN builders b ON b.id = d.builder_id
    WHERE d.id = OLD.draft_id FOR KEY SHARE OF d;
  SELECT cleanup_started_at, cleanup_completed_at
    INTO cleanup_started, cleanup_completed
    FROM social_audio_draft_storage WHERE draft_id = OLD.draft_id;

  IF linked_builder_slug = 'social-audio' AND (
    cleanup_started IS NOT NULL OR cleanup_completed IS NOT NULL
  ) AND NOT (
    (OLD.status = 'pending' AND NEW.status = 'failed'
      AND NEW.package_code = OLD.package_code AND NEW.draft_id = OLD.draft_id
      AND NEW.snapshot_key IS NOT DISTINCT FROM OLD.snapshot_key)
    OR (OLD.status IN ('pending', 'failed') AND NEW.status = 'paid'
      AND OLD.stripe_checkout_session_id IS NOT NULL
      AND NEW.stripe_checkout_session_id IS NOT DISTINCT FROM OLD.stripe_checkout_session_id
      AND NEW.package_code = OLD.package_code AND NEW.draft_id = OLD.draft_id
      AND NEW.snapshot_key IS NOT DISTINCT FROM OLD.snapshot_key)
    OR (OLD.status = 'paid' AND NEW.status = 'refunded'
      AND NEW.package_code = OLD.package_code AND NEW.draft_id = OLD.draft_id
      AND NEW.snapshot_key IS NOT DISTINCT FROM OLD.snapshot_key)
  ) THEN
    RAISE EXCEPTION 'Social Audio order is unavailable after draft cleanup begins'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
-- statement-breakpoint

CREATE TRIGGER social_audio_order_cleanup_guard
  BEFORE INSERT OR UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION social_audio_order_cleanup_guard();
