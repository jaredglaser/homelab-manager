-- migrations/056_tls_enrollment_state.sql
-- The last certificate enrollment the dashboard ran on this host. All three NULL means none has run since this migration.
-- tls_enrollment_at is when a running enrollment started, or when a finished or interrupted one ended.

ALTER TABLE managed_hosts ADD COLUMN IF NOT EXISTS tls_enrollment_state TEXT;
ALTER TABLE managed_hosts ADD COLUMN IF NOT EXISTS tls_enrollment_result JSONB;
ALTER TABLE managed_hosts ADD COLUMN IF NOT EXISTS tls_enrollment_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'managed_hosts_tls_enrollment_check'
  ) THEN
    ALTER TABLE managed_hosts ADD CONSTRAINT managed_hosts_tls_enrollment_check
      CHECK (
        (tls_enrollment_state IS NULL AND tls_enrollment_result IS NULL AND tls_enrollment_at IS NULL)
        OR (tls_enrollment_state IN ('running', 'interrupted', 'errored') AND tls_enrollment_result IS NULL AND tls_enrollment_at IS NOT NULL)
        OR (tls_enrollment_state = 'done' AND tls_enrollment_result IS NOT NULL AND tls_enrollment_at IS NOT NULL)
      );
  END IF;
END
$$;
