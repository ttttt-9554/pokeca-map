-- Apply after guerrilla_run_log_compaction_v1.sql. Keep the existing private
-- summaries and hourly job. No changes to job schedules, senders or app data.
ALTER TABLE private.guerrilla_run_log_daily_v1
  DROP CONSTRAINT IF EXISTS guerrilla_run_log_daily_v1_job_name_check,
  ADD CONSTRAINT guerrilla_run_log_daily_v1_job_name_check
    CHECK (job_name <> '');

CREATE OR REPLACE FUNCTION private.guerrilla_compact_run_logs_v1()
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  retention CONSTANT interval := interval '168 hours';
  batch_limit CONSTANT integer := 5000;
  compacted bigint;
  daily_rows bigint;
  expected_rows bigint;
BEGIN
  -- Serialize manual backfills with the hourly collector.
  LOCK TABLE private.guerrilla_run_log_daily_v1 IN SHARE ROW EXCLUSIVE MODE NOWAIT;

  WITH batch AS MATERIALIZED (
    SELECT d.runid
    FROM cron.job_run_details d
    WHERE d.username = current_user AND d.database = current_database()
      AND d.status = 'succeeded' AND d.jobid IS NOT NULL
      AND pg_catalog.isfinite(d.start_time) AND pg_catalog.isfinite(d.end_time)
      AND d.end_time >= d.start_time AND d.end_time < pg_catalog.now() - retention
    ORDER BY d.runid
    LIMIT batch_limit
    FOR UPDATE SKIP LOCKED
  ), removed AS (
    DELETE FROM cron.job_run_details d USING batch b
    WHERE d.runid = b.runid
    RETURNING d.jobid, d.start_time, d.end_time
  ), grouped AS (
    -- A disabled or unregistered job can still have old history. Only keep
    -- a label and timing statistics, never the command or its return message.
    SELECT coalesce(nullif(j.jobname::text,''), 'jobid:' || r.jobid::text) AS job_name,
      (r.start_time AT TIME ZONE 'Asia/Tokyo')::date AS run_day,
      count(*) AS total_runs, min(r.start_time) AS first_started_at,
      max(r.end_time) AS last_finished_at,
      sum(extract(epoch FROM r.end_time - r.start_time) * 1000) AS total_duration_ms
    FROM removed r LEFT JOIN cron.job j
      ON j.jobid = r.jobid AND j.username = current_user
    GROUP BY 1, 2
  ), saved AS (
    INSERT INTO private.guerrilla_run_log_daily_v1 AS summary
      (job_name,run_day,total_runs,first_started_at,last_finished_at,total_duration_ms)
    SELECT job_name,run_day,total_runs,first_started_at,last_finished_at,total_duration_ms
    FROM grouped
    ON CONFLICT (job_name,run_day) DO UPDATE SET
      total_runs = summary.total_runs + excluded.total_runs,
      first_started_at = least(summary.first_started_at,excluded.first_started_at),
      last_finished_at = greatest(summary.last_finished_at,excluded.last_finished_at),
      total_duration_ms = summary.total_duration_ms + excluded.total_duration_ms,
      updated_at = pg_catalog.clock_timestamp()
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM removed), (SELECT count(*) FROM grouped),
         (SELECT count(*) FROM saved)
    INTO compacted, expected_rows, daily_rows;

  IF daily_rows <> expected_rows THEN
    RAISE EXCEPTION 'Cron summary incomplete: % of % groups', daily_rows, expected_rows;
  END IF;
  RETURN pg_catalog.jsonb_build_object('compacted',compacted,
    'updated_daily_rows',daily_rows,'raw_retention_hours',168,'batch_limit',batch_limit);
EXCEPTION WHEN lock_not_available THEN
  RETURN pg_catalog.jsonb_build_object('skipped',true,'reason','cleanup_running');
END;
$$;
REVOKE ALL ON FUNCTION private.guerrilla_compact_run_logs_v1()
  FROM PUBLIC,anon,authenticated,service_role;
