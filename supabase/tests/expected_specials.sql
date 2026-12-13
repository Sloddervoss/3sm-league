-- After round_interest_lab.sql and both interest migrations.
begin;
do $$ begin if current_database() <> 'race_interest_lab' then raise exception 'isolated lab only'; end if;
 assert (select count(*)=15 from endurance_interest_rounds where expected_month is not null);
 assert not has_function_privilege('anon','endurance_round_interest()','execute');
 assert not has_table_privilege('authenticated','endurance_interest_rounds','select');
end $$;
insert into endurance_interest_rounds(round_key,slug,season_year,track,expected_month,special_aliases,starts,classes)
 values ('lab-special','spa-24hr',2099,'Spa 24HR','2099-07-01','{spa-24hr,spa-24}','{}','{}');
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-0000-0000-000000000001';
select endurance_save_round_interest('lab-special',null,true,'{}',null);
do $$ declare j jsonb; begin
 select x into strict j from endurance_round_interest() x where x->>'key'='lab-special';
 assert j->>'mine'='true' and j->>'total'='1' and j->>'expectedMonth'='2099-07' and j->>'drivers' is null and j->'options'='[]'::jsonb;
 begin perform endurance_save_round_interest('lab-special',null,true,'{"2099-07-10 12:00Z"}',null);raise exception 'fake start';exception when invalid_parameter_value then null;end;
end $$;
reset role;
insert into endurance_iracing_events values
(gen_random_uuid(),'iracing:2098:spa-24',true,true,'date_only','Spa','{}','2099-08-03'),
(gen_random_uuid(),'iracing:2099:spa-24:week0',true,true,'date_only','Spa','{}','2099-08-03');
do $$ begin assert (select event_id is null from endurance_round_links where round_key='lab-special'); end $$;
insert into endurance_iracing_events values('10000000-0000-0000-0000-000000000001','iracing:2099:spa-24',true,true,'date_only','Spa','{}','2099-08-03');
set local role authenticated;
do $$ declare j jsonb; begin
 select x into strict j from endurance_round_interest() x where x->>'key'='lab-special';
 assert j->>'event'='10000000-0000-0000-0000-000000000001' and j->>'mine'='true' and j->'options'='[]'::jsonb;
 begin perform endurance_save_round_interest('lab-special',null,false,'{}',null);raise exception 'stale';exception when invalid_parameter_value then null;end;
end $$;
reset role;
update endurance_iracing_events set availability_status='exact_slots' where source_key='iracing:2099:spa-24';
insert into endurance_iracing_event_slots values(gen_random_uuid(),'10000000-0000-0000-0000-000000000001','2099-08-02 12:00Z',true);
set local role authenticated;
select endurance_save_round_interest('lab-special','10000000-0000-0000-0000-000000000001',true,'{"2099-08-02 12:00Z"}',null);
do $$ declare j jsonb; begin
 select x into strict j from endurance_round_interest() x where x->>'key'='lab-special';
 assert j->>'total'='1' and j#>>'{options,0,picked}'='true';
end $$;
reset role;
do $$ begin assert not exists(select from endurance_events);end $$;
rollback;
