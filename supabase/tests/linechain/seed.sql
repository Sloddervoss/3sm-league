DO $$ BEGIN
 IF current_database() <> 'pitwall_learning_p2_observation_s1' OR inet_server_addr() IS NOT NULL
    OR current_setting('listen_addresses') <> '' OR EXISTS(SELECT FROM auth.users)
 THEN RAISE EXCEPTION 'fresh linechain cluster required'; END IF;
END $$;
UPDATE pitwall_learning.runtime_settings SET worker_enabled=true,capture_enabled=true,observation_enabled=true,
 shadow_enabled=true,advice_enabled=false,automatic_personal_enrollment=false,fuel_collection_started_at=now()-interval '1 day';
INSERT INTO auth.users(id) VALUES ('11111111-2222-4333-8444-555555555555');
INSERT INTO pitwall_learning.account_policy(owner_user_id,capture_enabled,personal_fit_enabled,created_at,updated_at)
 VALUES ('11111111-2222-4333-8444-555555555555',true,true,now()-interval '1 hour',now()-interval '1 hour');
INSERT INTO public.simhub_devices(id,owner_user_id,device_status,paired_at,token_hash,connector_id,device_name)
 VALUES ('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee','11111111-2222-4333-8444-555555555555','active_unbound',
 now()-interval '1 hour',encode(sha256('linechain-synthetic-not-a-real-device-token'::bytea),'hex'),'linechain','fixture');
