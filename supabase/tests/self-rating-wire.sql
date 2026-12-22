-- Only after the regression harness rolls back the migration.
DO $$ BEGIN
  IF current_database() <> 'rating_disposable' OR inet_server_addr() IS NOT NULL THEN
    RAISE EXCEPTION 'Disposable local database only';
  END IF;
END $$;
\ir ../migrations/20261222090812_simhub_self_rating.sql
BEGIN;
SET LOCAL plpgsql.check_asserts = on;
INSERT INTO profiles(user_id,iracing_id) VALUES ('20000000-0000-4000-8000-000000000002','42');
INSERT INTO simhub_devices(id,owner_user_id) VALUES ('10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000002');
SET LOCAL request.jwt.claim.sub = '20000000-0000-4000-8000-000000000002';
SELECT set_my_rating_sync(true);
-- Fixture was generated just before opt-in. Move the synthetic consent back.
UPDATE rating_sync.consent SET last_capture=clock_timestamp()-interval '90 seconds';
CREATE TEMP TABLE wire AS SELECT :'probe'::jsonb AS probe, :'sample'::jsonb AS sample;
DO $$ DECLARE body jsonb; BEGIN
  FOR body IN SELECT probe FROM wire UNION ALL SELECT sample FROM wire LOOP
    ASSERT simhub_self_rating((body->>'p_device_id')::uuid,(body->>'p_owner_user_id')::uuid,
      (body->>'p_captured_at')::timestamptz,nullif(body->'p_sample','null'::jsonb)) = 42;
  END LOOP;
  ASSERT (SELECT irating=1900 AND safety_rating='A 3.45' FROM profiles WHERE user_id=auth.uid());
END $$;
ROLLBACK;
\echo Connector -> Edge -> SQL wire passed.