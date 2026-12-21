-- Synthetic seed for workers/pitwall-learning/line_test.sh on a private,
-- disposable copy of the fuel-source-guard fixture only. No raw frame relay.
DO $$ BEGIN
 IF current_database() NOT LIKE 'lineshadow%' OR inet_server_addr() IS NOT NULL THEN RAISE EXCEPTION 'fixture required'; END IF;
 ASSERT NOT has_table_privilege('pitwall_learning_worker','pitwall_learning.line_shadow','SELECT');
 ASSERT NOT has_function_privilege('service_role','pitwall_learning.line_source(uuid,uuid)','execute');
 ASSERT NOT has_function_privilege('authenticated','pitwall_learning.line_store(uuid,uuid,text,jsonb)','execute');
END $$;
UPDATE pitwall_learning.runtime_settings SET worker_enabled=true,capture_enabled=true,observation_enabled=true,
 shadow_enabled=true,advice_enabled=false,automatic_personal_enrollment=false,fuel_collection_started_at=now()-interval '1 day';
CREATE OR REPLACE FUNCTION public.fixture_line(i integer, race integer, n integer, t timestamptz,
 lap_seconds integer DEFAULT 2, variant jsonb DEFAULT '{}') RETURNS void LANGUAGE plpgsql AS $$
DECLARE
 u uuid:=md5('line-owner'||i)::uuid; d uuid:=('00000000-0000-4000-8000-00000000000'||i)::uuid;
 obs text:='sim-uid'||race||'-s1'; fuel boolean:=i=1; kind text:=CASE WHEN i=3 THEN 'Practice' ELSE 'Race' END;
 b jsonb; o jsonb; row_data jsonb; result text; a timestamptz:=t-make_interval(secs=>lap_seconds);
 -- At 25 Hz even the two-second positive control covers exactly 98%.
 samples integer:=25*lap_seconds;
 cov jsonb:=jsonb_build_object('sampleCount',samples,'maxGapSeconds',0.04,'validDurationSeconds',lap_seconds-0.04);
BEGIN
 IF n=1 AND race=1 THEN
  INSERT INTO auth.users(id) VALUES(u);
  INSERT INTO pitwall_learning.account_policy(owner_user_id,capture_enabled,personal_fit_enabled,created_at,updated_at)
   VALUES(u,true,true,a-interval '1 hour',a-interval '1 hour');
  INSERT INTO public.simhub_devices(id,owner_user_id,device_status,paired_at,token_hash,connector_id,device_name)
   VALUES(d,u,'active_unbound',a-interval '1 hour',repeat(md5(d::text),2),'line'||i,'line'||i);
 END IF;
 INSERT INTO public.simhub_telemetry_latest(device_id,owner_user_id,connector_version,session_id,received_at,captured_at,
  sequence,connector_id,simhub_version,game,telemetry,v3_normalized)
 VALUES(d,u,'0.7.6.12','transport',clock_timestamp(),t,n,'line'||i,'1','IRacing','{}',jsonb_build_object(
 'transportSessionId','transport','source','{"connectorVersion":"0.7.6.12"}'::jsonb,
 'observationPolicyRequested',true,'session',jsonb_build_object('sessionType',kind,'observedSessionId',obs,'sessionState','racing'),
 'timing',jsonb_build_object('completedLaps',n),
 'identity','{"carId":"c","trackId":1,"trackConfig":"x","currentDriverId":"d"}'::jsonb))
 ON CONFLICT(device_id) DO UPDATE SET received_at=clock_timestamp(),captured_at=t,sequence=n,v3_normalized=excluded.v3_normalized;
 b:=jsonb_build_object('sessionType',kind,'regime','free','startMs',1000*lap_seconds*n,'endMs',1000*lap_seconds*(n+1),
  'startGapMs',40,'endGapMs',40,'coastMs',100);
 IF fuel THEN b:=b||jsonb_build_object('startMl',60000-3000*n,'endMl',57000-3000*n); END IF;
 o:=jsonb_build_object('version',2,'capture',jsonb_build_object('deviceId',d),'lineV1',b,
  'interval',jsonb_build_object('firstSampleAt',to_char(a AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'lastSampleAt',to_char(t AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'samples',samples,'maxGapSeconds',0.04,'unknownSeconds',0,'edgeBeforeSeconds',0,'edgeAfterSeconds',0.04),
  'context',jsonb_build_object('carId','c','trackId',1,'trackName','test','trackConfig','x','sessionNumber',1,'sessionUniqueId',race),
  'fuelQuality',jsonb_build_object('driverId','d','pitRoad',false,'refuel',CASE WHEN fuel THEN false END,'driverChanged',false,'resetOrTow',false));
 row_data:=jsonb_build_object('device_id',d,'summary_uid',md5(obs||d||':'||n)::uuid,'summary_id',obs||n,'segment_id','seg',
   'transport_session_id','transport','delivered_session_id','transport','observed_session_id',obs,
   'lap_number',n,'started_at',a,'ended_at',t,'observation',o,
   'record_revision',1,'aggregation_version',1,'complete',fuel,
   'coverage',jsonb_build_object('temperature',cov,'load',cov));
 IF fuel THEN row_data:=jsonb_set(row_data,'{coverage,fuel}',cov)||jsonb_build_object('fuel_start_litres',60-3*n,'fuel_end_litres',57-3*n);
 ELSE row_data:=row_data||'{"invalid_reasons":["coverage_missing:fuel"]}'; END IF;
 -- Mutate synthetic inputs before hashing, capture and duplicate detection.
 IF variant ? 'refuel' THEN o:=jsonb_set(o,'{fuelQuality,refuel}',variant->'refuel'); END IF;
 IF variant ? 'layout' THEN o:=jsonb_set(o,'{context,trackConfig}',variant->'layout'); END IF;
 IF variant ? 'noAnchors' THEN o:=o#-'{lineV1,startMl}'#-'{lineV1,endMl}'; END IF;
 row_data:=jsonb_set(row_data,'{observation}',o)||(variant-ARRAY['refuel','layout','noAnchors']);
 result:=public.simhub_apply_lap_row(row_data); ASSERT result='accepted',result;
 result:=public.simhub_apply_lap_row(row_data); ASSERT result='duplicate',result;
END $$;
