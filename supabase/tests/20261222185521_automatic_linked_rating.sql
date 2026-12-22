\ir ../migrations/20261222090812_simhub_self_rating.sql
\ir ../migrations/20261222185521_automatic_linked_rating.sql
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
  ASSERT NOT has_function_privilege('authenticated','set_my_rating_sync(boolean)','execute');
  ASSERT NOT has_function_privilege('authenticated','simhub_self_rating(uuid,uuid,timestamptz,jsonb)','execute');
  UPDATE profiles SET iracing_id='123',irating=1500,safety_rating='B 3.00',rating_source='self',rating_updated_at=NULL WHERE user_id=me;
  UPDATE profiles SET iracing_id='0123',irating=NULL WHERE user_id=other_id;
  ASSERT simhub_self_rating(device,me,clock_timestamp(),NULL) IS NULL;
  UPDATE profiles SET iracing_id='456' WHERE user_id=other_id;
  UPDATE simhub_devices SET revoked_at=now();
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
  RESET ROLE;
  ASSERT NOT EXISTS (SELECT FROM rating_sync.consent);
  UPDATE profiles SET iracing_id='789' WHERE user_id=me;
  ASSERT NOT EXISTS (SELECT FROM rating_sync.capture_order);
  ASSERT simhub_self_rating(device,me,clock_timestamp(),sample) IS NULL;
  ASSERT (SELECT irating IS NULL FROM profiles WHERE user_id=me);
END $$;
\ir ../rollbacks/20261222185521_automatic_linked_rating.sql
DO $$ BEGIN
  ASSERT has_function_privilege('authenticated','set_my_rating_sync(boolean)','execute');
  ASSERT simhub_self_rating('00000000-0000-0000-0000-000000000003','00000000-0000-0000-0000-000000000001',clock_timestamp(),NULL) IS NULL;
END $$;
\echo Automatic ratings and rollback passed.
