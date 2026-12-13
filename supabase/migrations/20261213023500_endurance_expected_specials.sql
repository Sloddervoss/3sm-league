begin;
-- Month buckets from 2026 team events, not scheduled starts. No invented race dates.
alter table public.endurance_interest_rounds
  add column expected_month date, add column special_aliases text[],
  alter column week_start drop not null, drop constraint endurance_interest_rounds_starts_check,
  add constraint endurance_round_kind check (
    (expected_month is null and special_aliases is null and week_start is not null and cardinality(starts)>0)
    or (expected_month is not null and extract(year from expected_month)=season_year and extract(day from expected_month)=1
      and week_start is null and cardinality(starts)=0 and special_aliases is not null and cardinality(special_aliases)>0));
insert into public.endurance_interest_rounds(round_key,slug,season_year,track,expected_month,special_aliases,starts,classes) values
 ('special:2027:daytona-24','daytona-24',2027,'Daytona 24','2027-01-01',array['daytona-24'],'{}','{}'),
 ('special:2027:bathurst-12','bathurst-12',2027,'Bathurst 12','2027-02-01',array['bathurst-12'],'{}','{}'),
 ('special:2027:sebring-12hr','sebring-12hr',2027,'Sebring 12HR','2027-03-01',array['sebring-12hr', 'sebring-12'],'{}','{}'),
 ('special:2027:nurburgring-24h','nurburgring-24h',2027,'Nürburgring 24h','2027-05-01',array['nurburgring-24h'],'{}','{}'),
 ('special:2027:4-hours-at-thruxton','4-hours-at-thruxton',2027,'4 Hours at Thruxton','2027-05-01',array['4-hours-at-thruxton'],'{}','{}'),
 ('special:2027:watkins-glen-6-hour','watkins-glen-6-hour',2027,'Watkins Glen 6 Hour','2027-06-01',array['watkins-glen-6-hour'],'{}','{}'),
 ('special:2027:spa-24hr','spa-24hr',2027,'Spa 24HR','2027-07-01',array['spa-24hr', 'spa-24'],'{}','{}'),
 ('special:2027:6-hours-of-road-america','6-hours-of-road-america',2027,'6 Hours Of Road America','2027-07-01',array['6-hours-of-road-america'],'{}','{}'),
 ('special:2027:portimao-1000','portimao-1000',2027,'Portimao 1000','2027-08-01',array['portimao-1000', 'portimao-1000km'],'{}','{}'),
 ('special:2027:suzuka-1000km','suzuka-1000km',2027,'Suzuka 1000km','2027-09-01',array['suzuka-1000km'],'{}','{}'),
 ('special:2027:britcar-24hr','britcar-24hr',2027,'Britcar 24HR','2027-09-01',array['britcar-24hr', 'britcar-24'],'{}','{}'),
 ('special:2027:petit-le-mans','petit-le-mans',2027,'Petit Le Mans','2027-09-01',array['petit-le-mans'],'{}','{}'),
 ('special:2027:bathurst-1000','bathurst-1000',2027,'Bathurst 1000','2027-10-01',array['bathurst-1000'],'{}','{}'),
 ('special:2027:8-hours-of-indianapolis','8-hours-of-indianapolis',2027,'8 Hours of Indianapolis','2027-10-01',array['8-hours-of-indianapolis'],'{}','{}'),
 ('special:2027:imsa-classic-500','imsa-classic-500',2027,'IMSA Classic 500','2027-04-01',array['imsa-classic-500'],'{}','{}');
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
  case when cardinality(c.local_class_ids)>0 then c.local_class_ids else r.classes end as classes
from public.endurance_interest_rounds r left join unique_match c using(round_key)
where r.expected_month is null and (c.id is null or (c.matches=1 and c.weeks=1 and nullif(trim(c.circuit),'') is not null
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
create or replace function public.endurance_round_interest() returns setof jsonb
language plpgsql stable security definer set search_path=pg_catalog,public,auth,pg_temp as $$
declare me uuid:=auth.uid(); manager boolean:=coalesce(public.is_endurance_manager(me),false);
begin
 if me is null then raise insufficient_privilege; end if;
 return query with drivers as materialized (select * from public.endurance_round_drivers)
 select jsonb_build_object('key',l.round_key,'track',l.track,'event',l.event_id,'classes',l.classes,
   'total',(select count(*) from drivers d where d.round_key=l.round_key),
   'mine',own.user_id is not null,'choice',own.choice,'changed',coalesce(own.changed,false),
   'expectedMonth',to_char(meta.expected_month,'YYYY-MM'),
   'options',coalesce((select jsonb_agg(jsonb_build_object('at',t,'picked',coalesce(t=any(own.available),false),
      'count',(select count(*) from drivers d where d.round_key=l.round_key and t=any(d.available))) order by t)
      from unnest(l.times) t where t>now()),'[]'::jsonb),
   'drivers',case when manager then (select coalesce(jsonb_agg(jsonb_build_object(
     'name',coalesce(nullif(p.iracing_name,''),nullif(p.display_name,''),'Coureur'),
     'choice',d.choice,'times',d.available,'changed',d.changed) order by p.iracing_name,p.display_name),'[]'::jsonb)
     from drivers d left join public.public_profiles p on p.user_id=d.user_id where d.round_key=l.round_key) end)
 from public.endurance_round_links l join public.endurance_interest_rounds meta using(round_key) left join drivers own on own.round_key=l.round_key and own.user_id=me
 where meta.expected_month is not null or now()<any(l.times);
end $$;

create or replace function public.endurance_save_round_interest(p_key text,p_event uuid,p_interested boolean,p_times timestamptz[],p_class text)
returns void language plpgsql security definer set search_path=pg_catalog,public,auth,pg_temp as $$
declare me uuid:=auth.uid(); r record; s record;
begin
 if me is null then raise insufficient_privilege; end if;
 if p_interested is null or p_times is null or cardinality(p_times)>32 then raise invalid_parameter_value; end if;
 perform pg_advisory_xact_lock(hashtextextended(me::text||p_key,0));
 select * into r from public.endurance_round_links where round_key=p_key;
 if not found or p_event is distinct from r.event_id or (cardinality(r.times)>0 and not(clock_timestamp()<any(r.times))) then
   raise exception 'Round changed or unavailable' using errcode='22023'; end if;
 if exists(select from unnest(p_times) t where t is null or t<=clock_timestamp() or not(t=any(r.times)))
   or (p_class is not null and not coalesce(p_class=any(r.classes),false)) then raise invalid_parameter_value; end if;
 if p_interested then
   insert into public.endurance_round_preferences(round_key,user_id,starts,class_choice)
   values(p_key,me,case when p_event is null then array(select distinct t from unnest(p_times) t order by t) else '{}'::timestamptz[] end,p_class)
   on conflict(round_key,user_id) do update set starts=excluded.starts,class_choice=excluded.class_choice;
 else
   delete from public.endurance_round_preferences where round_key=p_key and user_id=me;
   delete from public.endurance_iracing_event_interest where catalog_event_id=p_event and user_id=me;
 end if;
 -- Once official, delegate changes to the existing slot writer. Never register anyone.
 if p_event is not null then
   for s in select id,session_start_at from public.endurance_iracing_event_slots
     where catalog_event_id=p_event and active and session_start_at>clock_timestamp() and session_start_at=any(r.times) order by id loop
     perform public.endurance_set_iracing_slot_interest(s.id,p_interested and s.session_start_at=any(p_times));
   end loop;
 end if;
end $$;
notify pgrst,'reload schema';
commit;
