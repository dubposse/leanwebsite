-- Social Audio draft history and durable storage-operation tracking.
-- Existing rows are intentionally not backfilled; their current storage_key remains authoritative.

CREATE TABLE social_audio_draft_storage (
  draft_id uuid PRIMARY KEY REFERENCES drafts (id) ON DELETE RESTRICT,
  previous_storage_key text,
  pending_storage_key text,
  pending_expected_storage_key text,
  pending_operation_id uuid,
  pending_until timestamptz,
  CHECK (
    previous_storage_key IS NULL
    OR previous_storage_key = 'drafts/' || draft_id::text || '/content'
    OR previous_storage_key ~ ('^drafts/' || draft_id::text || '/content-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
  ),
  CHECK (
    pending_storage_key IS NULL
    OR pending_storage_key ~ ('^drafts/' || draft_id::text || '/content-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
  ),
  CHECK (
    pending_expected_storage_key IS NULL
    OR pending_expected_storage_key = 'drafts/' || draft_id::text || '/content'
    OR pending_expected_storage_key ~ ('^drafts/' || draft_id::text || '/content-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
  ),
  CHECK ((pending_storage_key IS NULL) = (pending_operation_id IS NULL)),
  CHECK ((pending_storage_key IS NULL) = (pending_until IS NULL))
);
-- statement-breakpoint

CREATE TABLE social_audio_draft_cleanup (
  draft_id uuid NOT NULL REFERENCES drafts (id) ON DELETE RESTRICT,
  storage_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  eligible_after timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (draft_id, storage_key),
  CHECK (
    storage_key = 'drafts/' || draft_id::text || '/content'
    OR storage_key ~ ('^drafts/' || draft_id::text || '/content-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
  )
);
-- statement-breakpoint

CREATE INDEX social_audio_draft_cleanup_created_at_idx
  ON social_audio_draft_cleanup (created_at);
-- statement-breakpoint

CREATE TABLE social_audio_draft_read_leases (
  lease_id uuid PRIMARY KEY,
  draft_id uuid NOT NULL REFERENCES drafts (id) ON DELETE RESTRICT,
  storage_key text NOT NULL,
  lease_until timestamptz NOT NULL,
  CHECK (
    storage_key = 'drafts/' || draft_id::text || '/content'
    OR storage_key ~ ('^drafts/' || draft_id::text || '/content-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
  )
);
-- statement-breakpoint

CREATE INDEX social_audio_draft_read_leases_key_idx
  ON social_audio_draft_read_leases (draft_id, storage_key, lease_until);
-- statement-breakpoint

CREATE FUNCTION social_audio_draft_storage_validate() RETURNS trigger AS $$
DECLARE
  linked_builder_slug text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.draft_id IS DISTINCT FROM OLD.draft_id THEN
    RAISE EXCEPTION 'Social Audio draft storage association is immutable'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT b.slug INTO linked_builder_slug
    FROM drafts d JOIN builders b ON b.id = d.builder_id
    WHERE d.id = NEW.draft_id;

  IF linked_builder_slug IS DISTINCT FROM 'social-audio' THEN
    RAISE EXCEPTION 'draft storage history requires a Social Audio draft'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
-- statement-breakpoint

CREATE TRIGGER social_audio_draft_storage_validate
  BEFORE INSERT OR UPDATE ON social_audio_draft_storage
  FOR EACH ROW EXECUTE FUNCTION social_audio_draft_storage_validate();
-- statement-breakpoint

CREATE TRIGGER social_audio_draft_cleanup_validate
  BEFORE INSERT OR UPDATE ON social_audio_draft_cleanup
  FOR EACH ROW EXECUTE FUNCTION social_audio_draft_storage_validate();
-- statement-breakpoint

CREATE TRIGGER social_audio_draft_read_lease_validate
  BEFORE INSERT OR UPDATE ON social_audio_draft_read_leases
  FOR EACH ROW EXECUTE FUNCTION social_audio_draft_storage_validate();
-- statement-breakpoint

CREATE FUNCTION social_audio_draft_key_write_guard() RETURNS trigger AS $$
DECLARE
  linked_builder_slug text;
BEGIN
  IF NEW.storage_key IS NOT DISTINCT FROM OLD.storage_key THEN
    RETURN NEW;
  END IF;

  SELECT slug INTO linked_builder_slug FROM builders WHERE id = OLD.builder_id;
  IF linked_builder_slug = 'social-audio' AND NOT EXISTS (
    SELECT 1 FROM social_audio_draft_storage s
    WHERE s.draft_id = OLD.id
      AND s.pending_storage_key = NEW.storage_key
      AND s.pending_expected_storage_key IS NOT DISTINCT FROM OLD.storage_key
      AND s.pending_until > clock_timestamp()
  ) THEN
    RAISE EXCEPTION 'Social Audio storage key requires a current save reservation'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
-- statement-breakpoint

CREATE TRIGGER social_audio_draft_key_write_guard
  BEFORE UPDATE OF storage_key ON drafts
  FOR EACH ROW EXECUTE FUNCTION social_audio_draft_key_write_guard();