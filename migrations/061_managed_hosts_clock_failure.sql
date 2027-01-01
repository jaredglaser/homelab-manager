-- A host can also fail its check because its clock is wrong. The codes are the same as in HOST_PROBE_FAILURE_CODES.

ALTER TABLE managed_hosts DROP CONSTRAINT IF EXISTS managed_hosts_failure_check;
ALTER TABLE managed_hosts ADD CONSTRAINT managed_hosts_failure_check
  CHECK (
    (failure_code IS NULL OR failure_code IN ('offline', 'unreachable', 'awaiting-enrollment', 'agent-unhealthy', 'certificate-rejected', 'clock-wrong', 'health_check_failed'))
    AND (failure_detail IS NULL OR failure_code IS NOT NULL)
    AND (status <> 'healthy' OR failure_code IS NULL)
  );
