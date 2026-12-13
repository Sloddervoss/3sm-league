-- Isolated replay only. Load the production tables' schema (no data), preferences and a running lab lease first.
-- psql variable row6635 contains the read-only Production Endurance replay JSON.
do $$begin if current_database()<>'rollover_lab' then raise exception 'lab only'; end if; end$$;
select set_config('lab.rows',:'row6635',true) as snapshot \gset
do $$
declare rows jsonb:=current_setting('lab.rows')::jsonb; lease uuid; reply jsonb; e uuid; s uuid; j jsonb;
begin
 select id into strict lease from endurance_iracing_sync_runs where status='running';
 assert not has_function_privilege('authenticated','public.endurance_apply_season(uuid,jsonb)','execute');
 assert not has_function_privilege('anon','public.endurance_apply_season(uuid,jsonb)','execute');
 assert (select count(*)=36 and sum(cardinality(times))=114 from endurance_round_links where event_id is not null);
 select x into strict j from endurance_round_interest() x where x->>'key'='production-endurance-challenge:2026-12-15';
 assert j->>'mine'='true' and j->>'choice'='GR86' and j#>>'{options,0,picked}'='true';
 reply:=endurance_apply_season(lease,rows);
 assert reply->>'events_inserted'='0' and reply->>'slots_inserted'='0';
 begin perform endurance_apply_season(lease,jsonb_set(rows,'{1,slots}','[]'));raise exception 'invalid accepted';exception when invalid_parameter_value then null;end;
 select id into strict e from endurance_iracing_events where source_key=rows#>>'{0,source_key}';
 select id into strict s from endurance_iracing_event_slots where catalog_event_id=e and source_slot_key=rows#>>'{0,slots,0,source_slot_key}';
 insert into endurance_events(id,iracing_catalog_event_id,iracing_catalog_slot_id,name,status,visibility) values(gen_random_uuid(),e,s,'Test','completed','hidden');
 reply:=endurance_apply_season(lease,rows-0);assert reply->>'protected'='3';
 assert (select active from endurance_iracing_event_slots where id=s);
 delete from endurance_events where iracing_catalog_event_id=e;
 reply:=endurance_apply_season(lease,rows #- '{0,slots,0}');assert reply->>'retired'='0';
 reply:=endurance_apply_season(lease,rows #- '{0,slots,0}');assert reply->>'retired'='1';
 assert (select not active from endurance_iracing_event_slots where id=s);
 select x into strict j from endurance_round_interest() x where x->>'key'='production-endurance-challenge:2026-12-15';
 assert j->>'changed'='true' and j->>'mine'='true';
 perform endurance_apply_season(lease,rows);
 perform endurance_apply_season(lease,rows-0);perform endurance_apply_season(lease,rows-0);
 assert (select not active from endurance_iracing_events where id=e);
 assert not exists(select from endurance_round_links where round_key='production-endurance-challenge:2026-12-15');
 assert exists(select from endurance_covered_rounds() where round_key='production-endurance-challenge:2026-12-15');
 perform endurance_apply_season(lease,rows);
 assert (select active from endurance_iracing_events where id=e);
 assert (select active from endurance_iracing_event_slots where id=s);
end $$;
