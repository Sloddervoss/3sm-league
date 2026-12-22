-- Run via bash supabase/tests/run-self-rating.sh on a fresh isolated cluster.
\set ON_ERROR_STOP on
DO $$ BEGIN
  IF current_database() <> 'rating_disposable' OR inet_server_addr() IS NOT NULL THEN
    RAISE EXCEPTION 'Disposable local database only';
  END IF;
END $$;
SET plpgsql.check_asserts = on;
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role BYPASSRLS;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
CREATE TYPE app_role AS ENUM ('admin', 'super_admin', 'user');
CREATE TABLE user_roles(user_id uuid, role app_role, UNIQUE(user_id,role));
CREATE FUNCTION has_role(uuid,app_role) RETURNS boolean LANGUAGE sql AS $$
  SELECT EXISTS (SELECT FROM user_roles WHERE user_id = $1 AND role = $2)
$$;
CREATE TABLE teams(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text);
CREATE TABLE team_memberships(user_id uuid, team_id uuid, role text, UNIQUE(user_id,team_id));
CREATE TABLE profiles(user_id uuid PRIMARY KEY, iracing_id text, irating integer,
  safety_rating text, display_name text, iracing_name text, avatar_url text,
  team_id uuid, discord_id text);
ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
CREATE TABLE simhub_devices(id uuid PRIMARY KEY, owner_user_id uuid NOT NULL,
  revoked_at timestamptz, expires_at timestamptz);
INSERT INTO profiles(user_id) VALUES ('00000000-0000-0000-0000-000000000001'),
  ('00000000-0000-0000-0000-000000000002');
INSERT INTO user_roles VALUES ('00000000-0000-0000-0000-000000000002','admin');
INSERT INTO simhub_devices(id,owner_user_id) VALUES
  ('00000000-0000-0000-0000-000000000003','00000000-0000-0000-0000-000000000001');
\ir ../migrations/20261027090000_profile_team_assignment_rpc.sql
\ir ../migrations/20261222090812_simhub_self_rating.sql
\ir 20261027090000_profile_team_assignment_rpc.sql

DO $$
DECLARE
  me uuid := '00000000-0000-0000-0000-000000000001';
  other_id uuid := '00000000-0000-0000-0000-000000000002';
  device uuid := '00000000-0000-0000-0000-000000000003';
  sample jsonb := '{"userId":123,"carIdx":0,"driverCarIdx":0,"playerCarIdx":0,
    "category":"sports_car","licenseClass":"A","iRating":6000,"safetyRating":4.5}';
  bad jsonb;
  k text;
  t timestamptz;
  stored tid;
  fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY['get_my_rating_sync()', 'set_my_rating_sync(boolean)',
      'simhub_self_rating(uuid,uuid,timestamptz,jsonb)'] LOOP
    ASSERT NOT has_function_privilege('anon',fn,'execute');
    ASSERT has_function_privilege('authenticated',fn,'execute') = (fn NOT LIKE 'simhub%');
    ASSERT has_function_privilege('service_role',fn,'execute') = (fn LIKE 'simhub%');
  END LOOP;
  ASSERT NOT has_schema_privilege('authenticated','rating_sync','usage');
  ASSERT NOT has_table_privilege('authenticated','rating_sync.consent','SELECT,INSERT,UPDATE,DELETE');
  SET LOCAL ROLE authenticated;
  ASSERT NOT get_my_rating_sync() AND NOT set_my_rating_sync(true);
  PERFORM set_config('request.jwt.claim.sub',me::text,true);
  ASSERT NOT set_my_rating_sync(true);
  FOREACH k IN ARRAY ARRAY['0','00123','2147483648','999999999999'] LOOP
    PERFORM update_own_racing_profile(k,1500,'B 3.00');
    ASSERT NOT set_my_rating_sync(true);
  END LOOP;
  PERFORM update_own_racing_profile('123',1500,'B 3.00');
  SET LOCAL ROLE service_role;
  ASSERT simhub_self_rating(device,me,clock_timestamp(),NULL) IS NULL;
  RESET ROLE;
  UPDATE profiles SET iracing_id = '0123' WHERE user_id = other_id;
  SET LOCAL ROLE authenticated;
  ASSERT NOT set_my_rating_sync(true);
  RESET ROLE;
  UPDATE profiles SET iracing_id = '456' WHERE user_id = other_id;
  SET LOCAL ROLE authenticated;
  ASSERT set_my_rating_sync(true);
  ASSERT get_my_rating_sync();
  PERFORM set_config('request.jwt.claim.sub',other_id::text,true);
  ASSERT NOT get_my_rating_sync();
  ASSERT NOT set_my_rating_sync(false);
  RESET ROLE;
  UPDATE profiles SET iracing_id = '0123' WHERE user_id = other_id;
  SET LOCAL ROLE service_role;
  ASSERT simhub_self_rating(device,me,clock_timestamp(),NULL) IS NULL;
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub',me::text,true);
  ASSERT get_my_rating_sync();
  ASSERT NOT set_my_rating_sync(false);
  RESET ROLE;
  UPDATE profiles SET iracing_id = '456' WHERE user_id = other_id;
  SET LOCAL ROLE authenticated;
  ASSERT NOT get_my_rating_sync();
  ASSERT set_my_rating_sync(true);
  RESET ROLE;
  UPDATE simhub_devices SET revoked_at = now();
  SET LOCAL ROLE service_role;
  ASSERT simhub_self_rating(device,me,clock_timestamp(),sample) IS NULL;
  RESET ROLE;
  UPDATE simhub_devices SET revoked_at = NULL, expires_at = now();
  SET LOCAL ROLE service_role;
  ASSERT simhub_self_rating(device,me,clock_timestamp(),NULL) IS NULL;
  RESET ROLE;
  UPDATE simhub_devices SET expires_at = NULL;
  SET LOCAL ROLE service_role;
  t := clock_timestamp();
  ASSERT simhub_self_rating(device,other_id,t,sample) IS NULL;
  ASSERT simhub_self_rating(other_id,me,t,sample) IS NULL;
  ASSERT simhub_self_rating(device,me,NULL,sample) IS NULL;
  ASSERT simhub_self_rating(device,me,t - interval '91s',sample) IS NULL;
  ASSERT simhub_self_rating(device,me,t + interval '6s',sample) IS NULL;
  ASSERT simhub_self_rating(device,me,t,NULL) = 123;
  FOR k IN SELECT jsonb_object_keys(sample) LOOP
    ASSERT simhub_self_rating(device,me,t,sample - k) IS NULL, k;
    ASSERT simhub_self_rating(device,me,t,sample || jsonb_build_object(k,NULL)) IS NULL, k;
    ASSERT simhub_self_rating(device,me,t,sample || jsonb_build_object(k,false)) IS NULL, k;
  END LOOP;
  FOR bad IN SELECT value FROM jsonb_array_elements('[
    {"userId":456},{"userId":"123"},{"playerCarIdx":1},{"driverCarIdx":1},{"carIdx":1},
    {"carIdx":64,"playerCarIdx":64,"driverCarIdx":64},
    {"carIdx":0.5,"playerCarIdx":0.5,"driverCarIdx":0.5},
    {"category":"road"},{"licenseClass":"P"},{"unexpected":true},
    {"iRating":1},{"iRating":20001},{"iRating":2.1},{"iRating":"6000"},
    {"safetyRating":0.99},{"safetyRating":5},{"safetyRating":3.141},{"safetyRating":"4.5"}]') LOOP
    ASSERT simhub_self_rating(device,me,t,sample || bad) IS NULL;
  END LOOP;
  ASSERT simhub_self_rating(device,me,t,'null') IS NULL;
  ASSERT simhub_self_rating(device,me,t,'[]') IS NULL;
  ASSERT (SELECT irating = 1500 AND rating_source = 'self' FROM profiles WHERE user_id = me);
  ASSERT simhub_self_rating(device,me,t,sample) = 123;
  ASSERT (SELECT irating = 6000 AND safety_rating = 'A 4.50' AND rating_updated_at = t
    AND rating_source = 'imported' FROM profiles WHERE user_id = me);
  SELECT ctid INTO stored FROM profiles WHERE user_id = me;
  ASSERT simhub_self_rating(device,me,t + interval '2s',sample) = 123;
  PERFORM simhub_self_rating(device,me,t + interval '1s',sample || '{"iRating":3000}');
  ASSERT (SELECT ctid = stored AND rating_updated_at = t FROM profiles WHERE user_id = me);
  ASSERT (SELECT irating IS NULL FROM profiles WHERE user_id = other_id);
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub',me::text,true);
  PERFORM update_own_racing_profile('123',2000,'D 2.00');
  ASSERT get_my_rating_sync();
  ASSERT NOT set_my_rating_sync(false);
  PERFORM update_own_racing_profile('789',NULL,NULL);
  RESET ROLE;
  ASSERT (SELECT irating IS NULL AND safety_rating IS NULL AND rating_updated_at IS NULL
    AND rating_source='self' FROM profiles WHERE user_id=me);
  SET LOCAL ROLE authenticated;
  ASSERT set_my_rating_sync(true);
  PERFORM update_own_racing_profile(NULL,NULL,NULL);
  PERFORM update_own_racing_profile('123',NULL,NULL);
  ASSERT NOT get_my_rating_sync();
  SET LOCAL ROLE service_role;
  ASSERT simhub_self_rating(device,me,clock_timestamp(),sample) IS NULL;
  ASSERT (SELECT irating IS NULL FROM profiles WHERE user_id = me);
  SET LOCAL ROLE authenticated;
  ASSERT set_my_rating_sync(true);
  ASSERT NOT set_my_rating_sync(false);
  ASSERT NOT get_my_rating_sync();
  ASSERT set_my_rating_sync(true);
END $$;

-- A later admin race import must survive a delayed session sample.
SET ROLE authenticated;
SET request.jwt.claim.sub = '00000000-0000-0000-0000-000000000002';
DO $$ BEGIN
  PERFORM admin_update_driver_ratings('00000000-0000-0000-0000-000000000001',7000,'B 3.33');
END $$;
SET ROLE service_role;
DO $$ BEGIN
  ASSERT simhub_self_rating('00000000-0000-0000-0000-000000000003',
    '00000000-0000-0000-0000-000000000001',
    (SELECT rating_updated_at FROM profiles WHERE iracing_id='123'),
    '{"userId":123,"carIdx":63,"driverCarIdx":63,"playerCarIdx":63,
      "category":"sports_car","licenseClass":"R","iRating":2,"safetyRating":1}') = 123;
END $$;
RESET ROLE;
\ir ../rollbacks/20261222090812_simhub_self_rating.sql
DO $$ BEGIN
  ASSERT to_regnamespace('rating_sync') IS NULL;
  ASSERT to_regprocedure('simhub_self_rating(uuid,uuid,timestamptz,jsonb)') IS NULL;
  ASSERT to_regprocedure('get_my_rating_sync()') IS NULL;
  ASSERT to_regprocedure('set_my_rating_sync(boolean)') IS NULL;
  ASSERT (SELECT irating = 7000 AND safety_rating='B 3.33' AND rating_source='imported'
          FROM profiles WHERE iracing_id='123');
  ASSERT (SELECT count(*) = 1 FROM simhub_devices);
END $$;
-- Reset synthetic fixture only after retention proof: both legacy actors must be manual.
UPDATE profiles SET rating_source='self', rating_updated_at=NULL, irating=NULL,
  safety_rating=NULL, iracing_id=NULL;
\ir 20261027090000_profile_team_assignment_rpc.sql
\echo Self-rating and legacy profile tests passed before and after rollback.
