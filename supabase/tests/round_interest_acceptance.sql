do $$ begin if current_database() <> 'race_interest_lab' then raise exception 'isolated lab only'; end if; end $$;
begin;
-- Test independently of the current season.
insert into endurance_interest_rounds values ('lab','test',2099,'2099-01-06','Track - Full',array['2099-01-09 07:00Z','2099-01-09 19:00Z']::timestamptz[],array['GT3','GTP']);
do $$ begin
 assert not has_function_privilege('anon','endurance_round_interest()','execute');
 assert not has_function_privilege('anon','endurance_save_round_interest(text,uuid,boolean,timestamptz[],text)','execute');
 assert not has_table_privilege('authenticated','endurance_round_preferences','select');
 assert not has_table_privilege('authenticated','endurance_round_drivers','select');
 assert not has_table_privilege('anon','endurance_round_links','select');
end $$;
set local role authenticated;
do $$ begin begin perform endurance_round_interest(); raise exception 'anonymous'; exception when insufficient_privilege then null; end; end $$;
set local request.jwt.claim.sub='00000000-0000-0000-0000-000000000001';
select endurance_save_round_interest('lab',null,true,'{}',null);
select endurance_save_round_interest('lab',null,true,'{"2099-01-09 07:00Z","2099-01-09 19:00Z"}','GT3');
do $$ declare j jsonb; begin
 select x into strict j from endurance_round_interest() x where x->>'key'='lab';
 assert j->>'total'='1' and j->>'mine'='true' and j->>'choice'='GT3' and j->>'drivers' is null;
 assert j#>>'{options,0,count}'='1' and j#>>'{options,1,count}'='1';
 begin perform endurance_save_round_interest('lab',null,true,'{}','Bogus'); raise exception 'invalid class accepted'; exception when invalid_parameter_value then null; end;
 begin perform endurance_save_round_interest('lab',null,true,'{"2099-01-09 12:00Z"}',null); raise exception 'invalid start accepted'; exception when invalid_parameter_value then null; end;
 begin perform endurance_save_round_interest('unknown',null,true,'{}',null); raise exception 'unknown accepted'; exception when invalid_parameter_value then null; end;
end $$;
set local request.jwt.claim.sub='00000000-0000-0000-0000-000000000002';
select endurance_save_round_interest('lab',null,true,'{}',null);
reset role;
insert into endurance_iracing_events values('10000000-0000-0000-0000-000000000001','iracing:2099:test:season7:week0:track',true,true,'exact_slots','Track',array['GT3','GTP']);
insert into endurance_iracing_event_slots values
('20000000-0000-0000-0000-000000000001','10000000-0000-0000-0000-000000000001','2099-01-09 07:00Z',true),
('20000000-0000-0000-0000-000000000002','10000000-0000-0000-0000-000000000001','2099-01-09 20:00Z',true);
insert into endurance_events values(gen_random_uuid(),'10000000-0000-0000-0000-000000000001','Test','registration_open','hidden','2099-01-08','{}');
do $$ begin assert not exists(select from endurance_notifications); end $$;
update endurance_events set visibility='invite_only',invited_user_ids='{00000000-0000-0000-0000-000000000002}';
do $$ begin assert (select count(*)=1 and bool_and(user_id='00000000-0000-0000-0000-000000000002') from endurance_notifications); end $$;
update endurance_events set visibility='open';
update endurance_events set status='registration_open';
do $$ begin assert (select count(*)=2 from endurance_notifications); end $$;
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-0000-0000-000000000003';
do $$ declare j jsonb; begin
 select x into strict j from endurance_round_interest() x where x->>'key'='lab';
 assert j->>'total'='2' and j->>'mine'='false' and jsonb_array_length(j->'drivers')=2;
 assert j#>>'{drivers,0,name}'='Driver 1' and j#>>'{drivers,0,changed}'='true';
 assert j#>>'{options,0,count}'='1' and j#>>'{options,1,count}'='0';
end $$;
set local request.jwt.claim.sub='00000000-0000-0000-0000-000000000001';
do $$ begin begin perform endurance_save_round_interest('lab',null,true,'{}',null); raise exception 'stale client accepted'; exception when invalid_parameter_value then null; end; end $$;
select endurance_save_round_interest('lab','10000000-0000-0000-0000-000000000001',true,'{"2099-01-09 20:00Z"}','GT3');
do $$ declare j jsonb; begin
 select x into strict j from endurance_round_interest() x where x->>'key'='lab';
 assert j->>'total'='2' and j->>'changed'='false' and j#>>'{options,1,picked}'='true' and j#>>'{options,0,picked}'='false';
end $$;
select endurance_save_round_interest('lab','10000000-0000-0000-0000-000000000001',false,'{}',null);
do $$ declare j jsonb; begin
 select x into strict j from endurance_round_interest() x where x->>'key'='lab';
 assert j->>'total'='1' and j->>'mine'='false';
end $$;
reset role;
update endurance_iracing_events set circuit='Unrelated';
do $$ begin assert not exists(select from endurance_round_links where round_key='lab'); end $$;
rollback;
