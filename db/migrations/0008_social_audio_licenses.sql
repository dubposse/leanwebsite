-- Versioned consent and processing state for new Social Audio orders only.
-- Existing orders are not backfilled.
CREATE TABLE social_audio_licenses (
  order_id uuid PRIMARY KEY REFERENCES orders (id) ON DELETE RESTRICT,
  license_version text NOT NULL CHECK (license_version ~ '^[0-9]+\.[0-9]+$'),
  license_text_sha256 text NOT NULL CHECK (license_text_sha256 ~ '^[0-9a-f]{64}$'),
  accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'ready', 'retryable_error', 'needs_review')),
  pdf_sha256 text CHECK (pdf_sha256 IS NULL OR pdf_sha256 ~ '^[0-9a-f]{64}$'),
  pdf_size integer CHECK (pdf_size IS NULL OR pdf_size BETWEEN 1 AND 52428800),
  generated_at timestamptz,
  processing_id uuid,
  processing_until timestamptz,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_attempt_at timestamptz,
  error_code text CHECK (error_code IS NULL OR error_code ~ '^[a-z0-9_]{1,64}$'),
  CHECK ((pdf_sha256 IS NULL) = (pdf_size IS NULL)),
  CHECK ((status = 'processing') = (processing_id IS NOT NULL AND processing_until IS NOT NULL)),
  CHECK (status = 'processing' OR (processing_id IS NULL AND processing_until IS NULL)),
  CHECK ((status = 'ready') = (generated_at IS NOT NULL)),
  CHECK (status <> 'ready' OR (pdf_sha256 IS NOT NULL AND pdf_size IS NOT NULL)),
  CHECK (status NOT IN ('retryable_error', 'needs_review') OR error_code IS NOT NULL),
  CHECK (status IN ('retryable_error', 'needs_review') OR error_code IS NULL)
);
-- statement-breakpoint

CREATE INDEX social_audio_licenses_processing_until_idx ON social_audio_licenses (processing_until)
  WHERE status = 'processing';
-- statement-breakpoint

CREATE FUNCTION social_audio_license_protect() RETURNS trigger AS $$
DECLARE
  eligible boolean;
  order_status text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT o.status = 'pending' AND o.stripe_checkout_session_id IS NULL
      AND o.package_code = 'social-audio' AND b.slug = 'social-audio'
      INTO eligible
      FROM orders o JOIN drafts d ON d.id = o.draft_id JOIN builders b ON b.id = d.builder_id
      WHERE o.id = NEW.order_id FOR UPDATE OF o, d;
    IF eligible IS DISTINCT FROM true OR NEW.status <> 'pending'
      OR NEW.pdf_sha256 IS NOT NULL OR NEW.attempt_count <> 0 OR NEW.last_attempt_at IS NOT NULL THEN
      RAISE EXCEPTION 'ineligible Social Audio license'
        USING ERRCODE = 'check_violation';
    END IF;
    -- The timestamp is always selected by the database rather than by the client.
    NEW.accepted_at := clock_timestamp();
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Social Audio license cannot be deleted'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.order_id IS DISTINCT FROM OLD.order_id
    OR NEW.license_version IS DISTINCT FROM OLD.license_version
    OR NEW.license_text_sha256 IS DISTINCT FROM OLD.license_text_sha256
    OR NEW.accepted_at IS DISTINCT FROM OLD.accepted_at THEN
    RAISE EXCEPTION 'Social Audio license consent is immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'ready' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'issued Social Audio license is immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.pdf_sha256 IS NOT NULL AND (
    NEW.pdf_sha256 IS DISTINCT FROM OLD.pdf_sha256 OR NEW.pdf_size IS DISTINCT FROM OLD.pdf_size
  ) THEN
    RAISE EXCEPTION 'Social Audio PDF integrity data is immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.attempt_count < OLD.attempt_count THEN
    RAISE EXCEPTION 'Social Audio attempt count cannot decrease'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
    (OLD.status = 'pending' AND NEW.status = 'processing')
    OR (OLD.status = 'processing' AND NEW.status IN ('ready', 'retryable_error', 'needs_review'))
    OR (OLD.status = 'retryable_error' AND NEW.status = 'processing')
  ) THEN
    RAISE EXCEPTION 'invalid Social Audio license transition'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'ready' AND OLD.status <> 'ready' THEN
    SELECT status INTO order_status FROM orders WHERE id = NEW.order_id FOR UPDATE;
    IF order_status IS DISTINCT FROM 'paid' THEN
      RAISE EXCEPTION 'license cannot be issued for an unpaid order'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
-- statement-breakpoint

CREATE TRIGGER social_audio_license_protect
  BEFORE INSERT OR UPDATE OR DELETE ON social_audio_licenses
  FOR EACH ROW EXECUTE FUNCTION social_audio_license_protect();
-- statement-breakpoint

CREATE FUNCTION social_audio_license_protect_order() RETURNS trigger AS $$
BEGIN
  IF (NEW.draft_id IS DISTINCT FROM OLD.draft_id OR NEW.package_code IS DISTINCT FROM OLD.package_code)
    AND EXISTS (SELECT 1 FROM social_audio_licenses WHERE order_id = OLD.id) THEN
    RAISE EXCEPTION 'licensed Social Audio order association is immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
-- statement-breakpoint

CREATE TRIGGER social_audio_license_protect_order
  BEFORE UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION social_audio_license_protect_order();
-- statement-breakpoint

CREATE FUNCTION social_audio_license_protect_draft() RETURNS trigger AS $$
BEGIN
  IF NEW.builder_id IS DISTINCT FROM OLD.builder_id
    AND EXISTS (
      SELECT 1 FROM orders o JOIN social_audio_licenses l ON l.order_id = o.id
      WHERE o.draft_id = OLD.id
    ) THEN
    RAISE EXCEPTION 'licensed Social Audio draft association is immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
-- statement-breakpoint

CREATE TRIGGER social_audio_license_protect_draft
  BEFORE UPDATE ON drafts
  FOR EACH ROW EXECUTE FUNCTION social_audio_license_protect_draft();
