begin;
lock table public.endurance_round_preferences in share row exclusive mode;
do $$ begin if exists(select from public.endurance_round_preferences join public.endurance_interest_rounds using(round_key) where expected_month is not null) then raise exception 'Preserve special interest before rollback'; end if; end $$;
create or replace function public.endurance_round_interest() returns setof jsonb
language plpgsql stable security definer set search_path=pg_catalog,public,auth,pg_temp as $$
declare me uuid:=auth.uid(); manager boolean:=coalesce(public.is_endurance_manager(me),false);
begin
 if me is null then raise insufficient_privilege; end if;
 return query with drivers as materialized (select * from public.endurance_round_drivers)
 select jsonb_build_object('key',l.round_key,'track',l.track,'event',l.event_id,'classes',l.classes,
   'total',(select count(*) from drivers d where d.round_key=l.round_key),
   'mine',own.user_id is not null,'choice',own.choice,'changed',coalesce(own.changed,false),
   'options',(select jsonb_agg(jsonb_build_object('at',t,'picked',coalesce(t=any(own.available),false),
      'count',(select count(*) from drivers d where d.round_key=l.round_key and t=any(d.available))) order by t)
      from unnest(l.times) t where t>now()),
   'drivers',case when manager then (select coalesce(jsonb_agg(jsonb_build_object(
     'name',coalesce(nullif(p.iracing_name,''),nullif(p.display_name,''),'Coureur'),
     'choice',d.choice,'times',d.available,'changed',d.changed) order by p.iracing_name,p.display_name),'[]'::jsonb)
     from drivers d left join public.public_profiles p on p.user_id=d.user_id where d.round_key=l.round_key) end)
 from public.endurance_round_links l left join drivers own on own.round_key=l.round_key and own.user_id=me
 where now()<any(l.times);
end $$;

create or replace function public.endurance_save_round_interest(p_key text,p_event uuid,p_interested boolean,p_times timestamptz[],p_class text)
returns void language plpgsql security definer set search_path=pg_catalog,public,auth,pg_temp as $$
declare me uuid:=auth.uid(); r record; s record;
begin
 if me is null then raise insufficient_privilege; end if;
 if p_interested is null or p_times is null or cardinality(p_times)>32 then raise invalid_parameter_value; end if;
 perform pg_advisory_xact_lock(hashtextextended(me::text||p_key,0));
 select * into r from public.endurance_round_links where round_key=p_key;
 if not found or p_event is distinct from r.event_id or not(clock_timestamp()<any(r.times)) then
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
where c.id is null or (c.matches=1 and c.weeks=1 and nullif(trim(c.circuit),'') is not null
  and (lower(r.track)=lower(c.circuit) or starts_with(lower(r.track),lower(c.circuit)||' - ')));
delete from public.endurance_interest_rounds where expected_month is not null;
alter table public.endurance_interest_rounds drop constraint endurance_round_kind,
 drop column special_aliases, drop column expected_month, alter column week_start set not null,
 add constraint endurance_interest_rounds_starts_check check(cardinality(starts)>0);
notify pgrst,'reload schema';
commit;
