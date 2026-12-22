-- bash supabase/tests/run-self-rating.sh --categories
DO $$ BEGIN
  IF current_database() <> 'rating_disposable' OR inet_server_addr() IS NOT NULL THEN
    RAISE EXCEPTION 'Disposable local database only';
  END IF;
END $$;
SET plpgsql.check_asserts = on;
BEGIN;
CREATE TABLE auth.users(id uuid PRIMARY KEY, email text);
INSERT INTO auth.users VALUES ('00000000-0000-0000-0000-000000000001','visible@example.org');
\ir ../migrations/20261104230000_public_profiles_requires_account.sql
\ir ../migrations/20261222090812_simhub_self_rating.sql
\ir ../migrations/20261222185521_automatic_linked_rating.sql
CREATE TEMP TABLE predecessor AS SELECT oid, pg_get_functiondef(oid) AS body, proacl
FROM pg_proc WHERE oid IN ('rating_sync.reset_capture_order()'::regprocedure,
  'simhub_self_rating(uuid,uuid,timestamptz,jsonb)'::regprocedure);
UPDATE profiles SET iracing_id='123',irating=1500,safety_rating='B 3.00',
  rating_source='self',rating_updated_at=NULL WHERE user_id='00000000-0000-0000-0000-000000000001';
UPDATE profiles SET iracing_id='456' WHERE user_id='00000000-0000-0000-0000-000000000002';
UPDATE simhub_devices SET revoked_at=NULL,expires_at=NULL;
\ir ../migrations/20261222192127_driver_category_ratings.sql
DO $$
DECLARE
  me uuid := '00000000-0000-0000-0000-000000000001';
  other_id uuid := '00000000-0000-0000-0000-000000000002';
  device uuid := '00000000-0000-0000-0000-000000000003';
  sample jsonb := '{"userId":123,"carIdx":0,"driverCarIdx":0,"playerCarIdx":0,
    "category":"sports_car","licenseClass":"A","iRating":6000,"safetyRating":4.5}';
  oval jsonb := sample || '{"category":"oval","licenseClass":"C","safetyRating":2.56,"iRating":3000}';
  t timestamptz := clock_timestamp() - interval '20s';
  k text;
  actor text;
BEGIN
  SET LOCAL ROLE service_role;
  ASSERT simhub_self_rating(device,me,t,NULL)=123;
  ASSERT simhub_self_rating(device,me,t,oval)=123, 'oval rejected';
  ASSERT (SELECT irating=1500 AND rating_source='self' AND rating_updated_at IS NULL FROM profiles WHERE user_id=me);
  ASSERT simhub_self_rating(device,me,t,sample)=123;
  ASSERT simhub_self_rating(device,me,t-interval '5s',oval || '{"category":"formula_car","iRating":2100}')=123;
  ASSERT simhub_self_rating(device,me,t,oval || '{"category":"dirt_oval","iRating":2200}')=123;
  ASSERT simhub_self_rating(device,me,t,oval || '{"category":"dirt_road","iRating":2300}')=123;
  ASSERT simhub_self_rating(device,me,t+interval '2s',oval)=123;
  ASSERT simhub_self_rating(device,me,t+interval '1s',oval || '{"iRating":4000}')=123;
  ASSERT simhub_self_rating(device,me,t+interval '2s',oval || '{"iRating":4100}')=123;
  ASSERT simhub_self_rating(device,me,t+interval '1s',sample || '{"iRating":6100}')=123;
  ASSERT simhub_self_rating(device,me,t,sample)=123;
  ASSERT (SELECT irating=6100 AND safety_rating='A 4.50' AND rating_source='imported'
    AND rating_updated_at=t+interval '1s' FROM profiles WHERE user_id=me);
  FOR k IN SELECT jsonb_object_keys(oval) LOOP
    ASSERT simhub_self_rating(device,me,now(),oval-k) IS NULL,k;
    ASSERT simhub_self_rating(device,me,now(),oval || jsonb_build_object(k,NULL)) IS NULL,k;
    ASSERT simhub_self_rating(device,me,now(),oval || jsonb_build_object(k,false)) IS NULL,k;
  END LOOP;
  FOREACH k IN ARRAY ARRAY['road','Oval',' oval','sports_car ',''] LOOP
    ASSERT simhub_self_rating(device,me,now(),oval || jsonb_build_object('category',k)) IS NULL,k;
  END LOOP;
  ASSERT simhub_self_rating(device,me,now(),oval || '{"driverCarIdx":1}') IS NULL;
  ASSERT simhub_self_rating(device,me,now(),oval || '{"userId":456}') IS NULL;
  ASSERT simhub_self_rating(device,other_id,now(),oval || '{"userId":456}') IS NULL;
  ASSERT simhub_self_rating(device,me,now()-interval '91s',oval) IS NULL;
  RESET ROLE;
  UPDATE simhub_devices SET revoked_at=now();
  ASSERT simhub_self_rating(device,me,now(),oval) IS NULL;
  UPDATE simhub_devices SET revoked_at=NULL,expires_at=now();
  ASSERT simhub_self_rating(device,me,now(),oval) IS NULL;
  UPDATE simhub_devices SET expires_at=NULL;
  UPDATE profiles SET iracing_id='0123' WHERE user_id=other_id;
  ASSERT simhub_self_rating(device,me,now(),oval) IS NULL;
  UPDATE profiles SET iracing_id='456' WHERE user_id=other_id;
  FOREACH actor IN ARRAY ARRAY['anon','authenticated'] LOOP
    ASSERT NOT has_function_privilege(actor,'simhub_self_rating(uuid,uuid,timestamptz,jsonb)','execute');
    ASSERT NOT has_schema_privilege(actor,'rating_sync','usage');
    ASSERT NOT has_table_privilege(actor,'rating_sync.category_ratings','select,insert,update,delete');
    EXECUTE format('SET LOCAL ROLE %I',actor);
    ASSERT (SELECT jsonb_object_agg(category,irating)='{"oval":3000,"formula_car":2100,"dirt_oval":2200,"dirt_road":2300}'::jsonb
      AND count(*)=4 AND bool_and(safety_rating='C 2.56') FROM get_driver_category_ratings(me));
    ASSERT NOT EXISTS (SELECT FROM get_driver_category_ratings(other_id));
    RESET ROLE;
    UPDATE auth.users SET email='hidden@test.cc';
    EXECUTE format('SET LOCAL ROLE %I',actor);
    ASSERT NOT EXISTS (SELECT FROM get_driver_category_ratings(me));
    RESET ROLE;
    UPDATE auth.users SET email='visible@example.org';
  END LOOP;
  ASSERT simhub_self_rating(device,me,now(),oval || '{"iRating":4200}')=123;
  ASSERT (SELECT irating=4200 FROM get_driver_category_ratings(me) WHERE category='oval');
  ASSERT (SELECT irating=6100 AND safety_rating='A 4.50' AND rating_updated_at=t+interval '1s'
    FROM profiles WHERE user_id=me);
  INSERT INTO auth.users VALUES (other_id,'second@example.org');
  INSERT INTO simhub_devices(id,owner_user_id) VALUES (other_id,other_id);
  SET LOCAL ROLE service_role;
  ASSERT simhub_self_rating(other_id,other_id,t,oval || '{"userId":456,"iRating":5555}')=456;
  SET LOCAL ROLE anon;
  ASSERT (SELECT count(*)=1 AND min(irating)=5555 FROM get_driver_category_ratings(other_id));
  ASSERT (SELECT irating=4200 FROM get_driver_category_ratings(me) WHERE category='oval');
  RESET ROLE;
  UPDATE profiles SET iracing_id=NULL WHERE user_id=other_id;
  DELETE FROM auth.users;
  ASSERT NOT EXISTS (SELECT FROM get_driver_category_ratings(me));
  UPDATE profiles SET iracing_id='789' WHERE user_id=me;
  ASSERT NOT EXISTS (SELECT FROM rating_sync.category_ratings);
  ASSERT simhub_self_rating(device,me,now(),oval) IS NULL;
  ASSERT simhub_self_rating(device,me,now(),oval || '{"userId":789}')=789;
  UPDATE profiles SET iracing_id=NULL WHERE user_id=me;
  ASSERT NOT EXISTS (SELECT FROM rating_sync.category_ratings);
  UPDATE profiles SET iracing_id='123' WHERE user_id=me;
  ASSERT simhub_self_rating(device,me,t,oval)=123;
  ASSERT simhub_self_rating(device,me,t,sample)=123;
END $$;
\ir ../rollbacks/20261222192127_driver_category_ratings.sql
DO $$ DECLARE
  me uuid := '00000000-0000-0000-0000-000000000001';
  device uuid := '00000000-0000-0000-0000-000000000003';
BEGIN
  ASSERT to_regclass('rating_sync.category_ratings') IS NULL;
  ASSERT to_regprocedure('get_driver_category_ratings(uuid)') IS NULL;
  ASSERT (SELECT count(*)=2 FROM predecessor b JOIN pg_proc p USING (oid)
    WHERE b.body=pg_get_functiondef(b.oid) AND b.proacl IS NOT DISTINCT FROM p.proacl);
  ASSERT (SELECT irating=6000 FROM profiles WHERE user_id=me);
  ASSERT EXISTS (SELECT FROM rating_sync.capture_order WHERE user_id=me);
  SET LOCAL ROLE service_role;
  ASSERT simhub_self_rating(device,me,now(),NULL)=123;
  ASSERT simhub_self_rating(device,me,now(),'{"userId":123,"carIdx":0,"driverCarIdx":0,"playerCarIdx":0,
    "category":"sports_car","licenseClass":"B","iRating":5000,"safetyRating":3}')=123;
  ASSERT (SELECT irating=5000 AND safety_rating='B 3.00' FROM profiles WHERE user_id=me);
END $$;
\echo Category ratings, visibility, .13 compatibility and rollback passed.
