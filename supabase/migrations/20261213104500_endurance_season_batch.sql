begin;
-- One validated edition per transaction. Only the scheduled backend can invoke this.
create function public.endurance_apply_season(p_run uuid,p_rows jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public,pg_temp as $$
declare
 e public.endurance_iracing_events; s public.endurance_iracing_event_slots; item jsonb;
 edition int:=(p_rows->0->>'iracing_season_id')::int; series int:=(p_rows->0->>'iracing_series_id')::int;
 eid uuid; prior public.endurance_iracing_events; before_slot public.endurance_iracing_event_slots;
 kept uuid[]:='{}'; seen uuid[]:='{}'; sid uuid; anchor date; slug text; missing record;
 inserted int:=0; changed int:=0; added int:=0; updated int:=0; protected int:=0; retired int:=0;
begin
 if not exists(select from public.endurance_iracing_sync_runs where id=p_run and status='running' for update)
   or not coalesce(jsonb_array_length(p_rows) between 1 and 60 and edition>0 and series>0,false) then raise invalid_parameter_value; end if;
 for item in select value from jsonb_array_elements(p_rows) loop
  e:=jsonb_populate_record(null::public.endurance_iracing_events,item);
  slug:=split_part(e.source_key,':',3);
  if e.iracing_season_id is distinct from edition or e.iracing_series_id is distinct from series or e.team_event is not true
     or e.active is not true or e.availability_status is distinct from 'exact_slots' or not coalesce(jsonb_array_length(item->'slots') between 1 and 500,false)
     or split_part(e.source_key,':',4) is distinct from 'season'||edition or not starts_with(e.source_key,'iracing:'||e.year||':') then raise invalid_parameter_value; end if;
  select * into prior from public.endurance_iracing_events where source_key=e.source_key for update;
  if prior.id is not null then
    if prior.iracing_season_id is distinct from edition or prior.iracing_series_id is distinct from series then raise exception 'Conflicting edition'; end if;
    if prior.source_hash<>e.source_hash then changed:=changed+1;end if;
    if jsonb_array_length(e.cars)=0 then e.cars:=prior.cars; e.class_ids:=prior.class_ids; e.local_car_ids:=prior.local_car_ids;end if;
    if cardinality(e.local_car_ids)=0 or cardinality(e.local_class_ids)=0 then e.local_class_ids:=prior.local_class_ids;end if;
  else inserted:=inserted+1;end if;
  -- Never copy an old car roster into a new edition. Keep preview choices until mapped.
  if cardinality(e.local_car_ids)=0 then e.local_class_ids:='{}';end if;
  insert into public.endurance_iracing_events(source_key,iracing_series_id,iracing_season_id,name,year,circuit,configuration,track_id,event_start_date,event_end_date,duration_minutes,class_ids,local_class_ids,local_car_ids,cars,team_event,official_url,poster_url,source_payload,source_hash,availability_status,active,source_updated_at)
  values(e.source_key,e.iracing_series_id,e.iracing_season_id,e.name,e.year,e.circuit,e.configuration,e.track_id,e.event_start_date,e.event_end_date,e.duration_minutes,e.class_ids,e.local_class_ids,e.local_car_ids,e.cars,e.team_event,e.official_url,e.poster_url,e.source_payload,e.source_hash,e.availability_status,e.active,now()) on conflict(source_key) do update set iracing_series_id=excluded.iracing_series_id,
      iracing_season_id=excluded.iracing_season_id,
      name=excluded.name,
      year=excluded.year,
      circuit=excluded.circuit,
      configuration=excluded.configuration,
      track_id=excluded.track_id,
      event_start_date=excluded.event_start_date,
      event_end_date=excluded.event_end_date,
      duration_minutes=excluded.duration_minutes,
      class_ids=excluded.class_ids,
      local_class_ids=excluded.local_class_ids,
      local_car_ids=excluded.local_car_ids,
      cars=excluded.cars,
      team_event=excluded.team_event,
      official_url=excluded.official_url,
      poster_url=excluded.poster_url,
      source_payload=excluded.source_payload,
      source_hash=excluded.source_hash,
      availability_status=excluded.availability_status,
      active=excluded.active,last_seen_at=now(),source_updated_at=now()
  returning id into eid;
  if eid=any(kept) then raise exception 'Duplicate event'; end if;
  kept:=array_append(kept,eid);
  for s in select * from jsonb_populate_recordset(null::public.endurance_iracing_event_slots,item->'slots') loop
    if s.active is not true or not starts_with(s.source_slot_key,e.source_key||':') then raise invalid_parameter_value; end if;
    select * into before_slot from public.endurance_iracing_event_slots where catalog_event_id=eid and source_slot_key=s.source_slot_key;
    if before_slot.id is null then added:=added+1;
    elsif before_slot.session_start_at<>s.session_start_at then raise exception 'Slot key reassigned';
    elsif before_slot.estimated_race_start_at is distinct from s.estimated_race_start_at or not before_slot.active then updated:=updated+1;end if;
    insert into public.endurance_iracing_event_slots(catalog_event_id,source_slot_key,session_start_at,practice_start_at,practice_duration_minutes,qualifying_start_at,qualifying_duration_minutes,transition_duration_minutes,estimated_race_start_at,race_duration_minutes,race_lap_limit,session_duration_minutes,session_timing_status,label,source,active)
    values(eid,s.source_slot_key,s.session_start_at,s.practice_start_at,s.practice_duration_minutes,s.qualifying_start_at,s.qualifying_duration_minutes,s.transition_duration_minutes,s.estimated_race_start_at,s.race_duration_minutes,s.race_lap_limit,s.session_duration_minutes,s.session_timing_status,s.label,s.source,s.active) on conflict(catalog_event_id,source_slot_key) do update set session_start_at=excluded.session_start_at,
      practice_start_at=excluded.practice_start_at,
      practice_duration_minutes=excluded.practice_duration_minutes,
      qualifying_start_at=excluded.qualifying_start_at,
      qualifying_duration_minutes=excluded.qualifying_duration_minutes,
      transition_duration_minutes=excluded.transition_duration_minutes,
      estimated_race_start_at=excluded.estimated_race_start_at,
      race_duration_minutes=excluded.race_duration_minutes,
      race_lap_limit=excluded.race_lap_limit,
      session_duration_minutes=excluded.session_duration_minutes,
      session_timing_status=excluded.session_timing_status,
      label=excluded.label,
      source=excluded.source,
      active=excluded.active,last_seen_at=now(),missing_successful_syncs=0
    returning id into sid;
    if sid=any(seen) then raise exception 'Duplicate slot';end if;
    seen:=array_append(seen,sid);
  end loop;
  if e.source_key like '%:week%' then
   anchor:=e.event_start_date-((extract(isodow from e.event_start_date)::int+5)%7);
   insert into public.endurance_interest_rounds(round_key,slug,season_year,week_start,track,starts,classes)
    values(slug||':'||to_char(anchor,'YYYY-MM-DD'),slug,e.year,anchor,e.circuit,
     array(select distinct session_start_at from public.endurance_iracing_event_slots where catalog_event_id=eid and id=any(seen) order by 1),e.local_class_ids)
    on conflict on constraint endurance_interest_rounds_slug_week_start_key do nothing;
  end if;
 end loop;
 -- Only this edition, only future times. Two complete consecutive snapshots; protect linked races.
 for missing in select t.id,t.catalog_event_id,t.missing_successful_syncs from public.endurance_iracing_event_slots t
  join public.endurance_iracing_events r on r.id=t.catalog_event_id
  where r.iracing_series_id=series and r.iracing_season_id=edition and split_part(r.source_key,':',4)='season'||edition
    and t.active and t.session_start_at>now() and not(t.id=any(seen)) loop
  if exists(select from public.endurance_events l where l.iracing_catalog_slot_id=missing.id or (l.iracing_catalog_event_id=missing.catalog_event_id and not(missing.catalog_event_id=any(kept)))) then
   protected:=protected+1;continue;
  end if;
  update public.endurance_iracing_event_slots set missing_successful_syncs=missing_successful_syncs+1,active=missing_successful_syncs<1 where id=missing.id;
  if missing.missing_successful_syncs>=1 then
    retired:=retired+1;
    update public.endurance_iracing_events r set active=false where r.id=missing.catalog_event_id and not(r.id=any(kept))
     and not exists(select from public.endurance_iracing_event_slots t where t.catalog_event_id=r.id and t.active and t.session_start_at>now());
  end if;
 end loop;
 if (select count(*) from public.endurance_iracing_event_slots where id=any(seen) and active)<>cardinality(seen) then raise exception 'Incomplete batch'; end if;
 return jsonb_build_object('events_seen',cardinality(kept),'events_inserted',inserted,'events_updated',changed,'slots_seen',cardinality(seen),'slots_inserted',added,'slots_updated',updated,'protected',protected,'retired',retired);
end $$;
revoke all on function public.endurance_apply_season(uuid,jsonb) from public,anon,authenticated;
grant execute on function public.endurance_apply_season(uuid,jsonb) to service_role;
-- An official round stays authoritative even after cancellation, so the PDF cannot revive it.
create function public.endurance_covered_rounds() returns table(round_key text)
language sql stable security definer set search_path=pg_catalog,public,auth,pg_temp as $$
 select distinct r.round_key from public.endurance_interest_rounds r
 join public.endurance_iracing_events e on e.team_event and e.availability_status='exact_slots'
  and starts_with(e.source_key,'iracing:'||r.season_year||':'||r.slug||':')
 join public.endurance_iracing_event_slots s on s.catalog_event_id=e.id
  and (s.session_start_at at time zone 'Europe/Amsterdam')::date between r.week_start and r.week_start+6
 where auth.uid() is not null and r.expected_month is null and r.week_start>=current_date-10;
$$;
revoke all on function public.endurance_covered_rounds() from public,anon;
grant execute on function public.endurance_covered_rounds() to authenticated;
create or replace view public.endurance_round_links with (security_invoker=true) as
with candidates as (
  select r.round_key, e.id, e.circuit, e.local_class_ids, array_agg(distinct s.session_start_at order by s.session_start_at) as times
  from public.endurance_interest_rounds r
  join public.endurance_iracing_events e on e.active and e.team_event and e.availability_status='exact_slots'
    and starts_with(e.source_key, 'iracing:'||r.season_year||':'||r.slug||':')
  join public.endurance_iracing_event_slots s on s.active and s.catalog_event_id=e.id
    and (s.session_start_at at time zone 'Europe/Amsterdam')::date between r.week_start and r.week_start+6
  group by r.round_key,e.id,e.circuit,e.local_class_ids
), unique_match as (
  select *, count(*) over(partition by round_key) as matches, count(*) over(partition by id) as weeks from candidates
)
select r.round_key,r.track,c.id as event_id,coalesce(c.times,r.starts) as times,
  case when r.slug='production-endurance-challenge' and cardinality(r.classes)>0 then r.classes when cardinality(c.local_class_ids)>0 then c.local_class_ids else r.classes end as classes
from public.endurance_interest_rounds r left join unique_match c using(round_key)
where r.expected_month is null and ((c.id is null and not exists (
  select from public.endurance_iracing_events retired join public.endurance_iracing_event_slots old on old.catalog_event_id=retired.id
  where not retired.active and retired.team_event and starts_with(retired.source_key,'iracing:'||r.season_year||':'||r.slug||':')
   and (old.session_start_at at time zone 'Europe/Amsterdam')::date between r.week_start and r.week_start+6)) or (c.matches=1 and c.weeks=1 and nullif(trim(c.circuit),'') is not null
  and (lower(r.track)=lower(c.circuit) or starts_with(lower(r.track),lower(c.circuit)||' - '))))
union all
-- Edition and exact canonical slug/alias only; never infer a Special from its venue.
select r.round_key,r.track,e.id,slots.times,coalesce(e.local_class_ids,'{}'::text[])
from public.endurance_interest_rounds r
left join lateral (
  select ev.*,count(*) over() as matches from public.endurance_iracing_events ev
  where ev.active and ev.team_event and ev.availability_status in ('date_only','exact_slots')
    and exists (select from unnest(r.special_aliases) a where ev.source_key='iracing:'||r.season_year||':'||a)
) e on true
cross join lateral (select array(select distinct s.session_start_at from public.endurance_iracing_event_slots s
  where s.catalog_event_id=e.id and s.active and e.availability_status='exact_slots' order by 1) as times) slots
where r.expected_month is not null and (
  (e.id is null and (now() at time zone 'Europe/Amsterdam')::date < (r.expected_month + interval '1 month')::date)
  or (e.matches=1 and ((e.availability_status='date_only' and e.event_end_date >= (now() at time zone 'Europe/Amsterdam')::date)
    or (e.availability_status='exact_slots' and now()<any(slots.times)))));
notify pgrst,'reload schema';
commit;