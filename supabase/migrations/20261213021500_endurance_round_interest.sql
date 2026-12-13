begin;
-- One stable identity per reviewed team round. No fake catalog events or slots.
create table public.endurance_interest_rounds (
  round_key text primary key, slug text not null, season_year integer not null,
  week_start date not null, track text not null, starts timestamptz[] not null,
  classes text[] not null, unique(slug,week_start), check(cardinality(starts)>0)
);
create table public.endurance_round_preferences (
  round_key text references public.endurance_interest_rounds on delete restrict,
  user_id uuid references auth.users(id) on delete cascade,
  starts timestamptz[] not null default '{}', class_choice text,
  primary key(round_key,user_id)
);
create index endurance_round_preferences_user on public.endurance_round_preferences(user_id);
alter table public.endurance_interest_rounds enable row level security;
alter table public.endurance_round_preferences enable row level security;
revoke all on public.endurance_interest_rounds, public.endurance_round_preferences from public, anon, authenticated, service_role;
insert into public.endurance_interest_rounds values
  ('gt-endurance-series-by-simucube:2026-12-15','gt-endurance-series-by-simucube',2027,'2026-12-15','Autodromo Nazionale Monza - Grand Prix',array['2026-12-19T09:00:00Z','2026-12-19T19:00:00Z','2026-12-20T17:00:00Z']::timestamptz[],array['GT3']::text[]),
  ('imsa-endurance-series:2026-12-15','imsa-endurance-series',2027,'2026-12-15','Watkins Glen International - Cup',array['2026-12-19T02:00:00Z','2026-12-19T07:00:00Z','2026-12-19T18:00:00Z','2026-12-20T14:00:00Z']::timestamptz[],array['GTP','LMP2','GT3']::text[]),
  ('production-endurance-challenge:2026-12-15','production-endurance-challenge',2027,'2026-12-15','Tsukuba Circuit - 2000 Full',array['2026-12-18T19:00:00Z','2026-12-19T07:00:00Z','2026-12-20T18:00:00Z']::timestamptz[],array['BMW M2','Clio','GR86','MX-5']::text[]),
  ('global-endurance-tour:2026-12-22','global-endurance-tour',2027,'2026-12-22','Circuit Paul Ricard - Grand Prix',array['2026-12-26T07:00:00Z','2026-12-26T18:00:00Z','2026-12-27T14:00:00Z']::timestamptz[],array['GTP','LMP2','GT3']::text[]),
  ('gt-endurance-series-by-simucube:2026-12-22','gt-endurance-series-by-simucube',2027,'2026-12-22','Road America - Full Course',array['2026-12-26T09:00:00Z','2026-12-26T19:00:00Z','2026-12-27T17:00:00Z']::timestamptz[],array['GT3']::text[]),
  ('production-endurance-challenge:2026-12-22','production-endurance-challenge',2027,'2026-12-22','Circuit Paul Ricard - East',array['2026-12-25T19:00:00Z','2026-12-26T07:00:00Z','2026-12-27T18:00:00Z']::timestamptz[],array['BMW M2','Clio','GR86','MX-5']::text[]),
  ('gt-endurance-series-by-simucube:2026-12-29','gt-endurance-series-by-simucube',2027,'2026-12-29','Circuit Paul Ricard - Grand Prix',array['2027-01-02T09:00:00Z','2027-01-02T19:00:00Z','2027-01-03T17:00:00Z']::timestamptz[],array['GT3']::text[]),
  ('imsa-endurance-series:2026-12-29','imsa-endurance-series',2027,'2026-12-29','Mobility Resort Motegi - Grand Prix',array['2027-01-02T02:00:00Z','2027-01-02T07:00:00Z','2027-01-02T18:00:00Z','2027-01-03T14:00:00Z']::timestamptz[],array['GTP','LMP2','GT3']::text[]),
  ('production-endurance-challenge:2026-12-29','production-endurance-challenge',2027,'2026-12-29','Virginia International Raceway - Full Course',array['2027-01-01T19:00:00Z','2027-01-02T07:00:00Z','2027-01-03T18:00:00Z']::timestamptz[],array['BMW M2','Clio','GR86','MX-5']::text[]),
  ('global-endurance-tour:2027-01-05','global-endurance-tour',2027,'2027-01-05','Canadian Tire Motorsports Park',array['2027-01-09T07:00:00Z','2027-01-09T18:00:00Z','2027-01-10T14:00:00Z']::timestamptz[],array['GTP','LMP2','GT3']::text[]),
  ('gt-endurance-series-by-simucube:2027-01-05','gt-endurance-series-by-simucube',2027,'2027-01-05','Watkins Glen International - Boot',array['2027-01-09T09:00:00Z','2027-01-09T19:00:00Z','2027-01-10T17:00:00Z']::timestamptz[],array['GT3']::text[]),
  ('production-endurance-challenge:2027-01-05','production-endurance-challenge',2027,'2027-01-05','Autódromo Hermanos Rodríguez - Grand Prix',array['2027-01-08T19:00:00Z','2027-01-09T07:00:00Z','2027-01-10T18:00:00Z']::timestamptz[],array['BMW M2','Clio','GR86','MX-5']::text[]),
  ('gt-endurance-series-by-simucube:2027-01-12','gt-endurance-series-by-simucube',2027,'2027-01-12','Nürburgring Grand-Prix-Strecke - Grand Prix',array['2027-01-16T09:00:00Z','2027-01-16T19:00:00Z','2027-01-17T17:00:00Z']::timestamptz[],array['GT3']::text[]),
  ('imsa-endurance-series:2027-01-12','imsa-endurance-series',2027,'2027-01-12','Daytona International Speedway - Road Course',array['2027-01-16T02:00:00Z','2027-01-16T07:00:00Z','2027-01-16T18:00:00Z','2027-01-17T14:00:00Z']::timestamptz[],array['GTP','LMP2','GT3']::text[]),
  ('production-endurance-challenge:2027-01-12','production-endurance-challenge',2027,'2027-01-12','Autodromo Internazionale del Mugello - Short',array['2027-01-15T19:00:00Z','2027-01-16T07:00:00Z','2027-01-17T18:00:00Z']::timestamptz[],array['BMW M2','Clio','GR86','MX-5']::text[]),
  ('global-endurance-tour:2027-01-19','global-endurance-tour',2027,'2027-01-19','MotorLand Aragón - Outer',array['2027-01-23T07:00:00Z','2027-01-23T18:00:00Z','2027-01-24T14:00:00Z']::timestamptz[],array['GTP','LMP2','GT3']::text[]),
  ('gt-endurance-series-by-simucube:2027-01-19','gt-endurance-series-by-simucube',2027,'2027-01-19','Daytona International Speedway - Road Course',array['2027-01-23T09:00:00Z','2027-01-23T19:00:00Z','2027-01-24T17:00:00Z']::timestamptz[],array['GT3']::text[]),
  ('production-endurance-challenge:2027-01-19','production-endurance-challenge',2027,'2027-01-19','[Legacy] Phoenix Raceway - 2008 - Road Course',array['2027-01-22T19:00:00Z','2027-01-23T07:00:00Z','2027-01-24T18:00:00Z']::timestamptz[],array['BMW M2','Clio','GR86','MX-5']::text[]),
  ('gt-endurance-series-by-simucube:2027-01-26','gt-endurance-series-by-simucube',2027,'2027-01-26','Silverstone Circuit - Grand Prix',array['2027-01-30T09:00:00Z','2027-01-30T19:00:00Z','2027-01-31T17:00:00Z']::timestamptz[],array['GT3']::text[]),
  ('imsa-endurance-series:2027-01-26','imsa-endurance-series',2027,'2027-01-26','Hockenheimring Baden-Württemberg - Grand Prix',array['2027-01-30T02:00:00Z','2027-01-30T07:00:00Z','2027-01-30T18:00:00Z','2027-01-31T14:00:00Z']::timestamptz[],array['GTP','LMP2','GT3']::text[]),
  ('production-endurance-challenge:2027-01-26','production-endurance-challenge',2027,'2027-01-26','New Hampshire Motor Speedway - Road Course with South Oval',array['2027-01-29T19:00:00Z','2027-01-30T07:00:00Z','2027-01-31T18:00:00Z']::timestamptz[],array['BMW M2','Clio','GR86','MX-5']::text[]),
  ('global-endurance-tour:2027-02-02','global-endurance-tour',2027,'2027-02-02','Autodromo Internazionale Enzo e Dino Ferrari - Grand Prix',array['2027-02-06T07:00:00Z','2027-02-06T18:00:00Z','2027-02-07T14:00:00Z']::timestamptz[],array['GTP','LMP2','GT3']::text[]),
  ('gt-endurance-series-by-simucube:2027-02-02','gt-endurance-series-by-simucube',2027,'2027-02-02','Circuit de Spa-Francorchamps - Grand Prix Pits',array['2027-02-06T09:00:00Z','2027-02-06T19:00:00Z','2027-02-07T17:00:00Z']::timestamptz[],array['GT3']::text[]),
  ('production-endurance-challenge:2027-02-02','production-endurance-challenge',2027,'2027-02-02','Okayama International Circuit - Full Course',array['2027-02-05T19:00:00Z','2027-02-06T07:00:00Z','2027-02-07T18:00:00Z']::timestamptz[],array['BMW M2','Clio','GR86','MX-5']::text[]),
  ('gt-endurance-series-by-simucube:2027-02-09','gt-endurance-series-by-simucube',2027,'2027-02-09','St. Petersburg Grand Prix - Grand Prix',array['2027-02-13T09:00:00Z','2027-02-13T19:00:00Z','2027-02-14T17:00:00Z']::timestamptz[],array['GT3']::text[]),
  ('imsa-endurance-series:2027-02-09','imsa-endurance-series',2027,'2027-02-09','Autodromo Internazionale del Mugello - Grand Prix',array['2027-02-13T02:00:00Z','2027-02-13T07:00:00Z','2027-02-13T18:00:00Z','2027-02-14T14:00:00Z']::timestamptz[],array['GTP','LMP2','GT3']::text[]),
  ('production-endurance-challenge:2027-02-09','production-endurance-challenge',2027,'2027-02-09','Circuit de Barcelona Catalunya - Historic',array['2027-02-12T19:00:00Z','2027-02-13T07:00:00Z','2027-02-14T18:00:00Z']::timestamptz[],array['BMW M2','Clio','GR86','MX-5']::text[]),
  ('global-endurance-tour:2027-02-16','global-endurance-tour',2027,'2027-02-16','Autódromo José Carlos Pace - Grand Prix',array['2027-02-20T07:00:00Z','2027-02-20T18:00:00Z','2027-02-21T14:00:00Z']::timestamptz[],array['GTP','LMP2','GT3']::text[]),
  ('gt-endurance-series-by-simucube:2027-02-16','gt-endurance-series-by-simucube',2027,'2027-02-16','Red Bull Ring - Grand Prix',array['2027-02-20T09:00:00Z','2027-02-20T19:00:00Z','2027-02-21T17:00:00Z']::timestamptz[],array['GT3']::text[]),
  ('production-endurance-challenge:2027-02-16','production-endurance-challenge',2027,'2027-02-16','Road America - Full Course',array['2027-02-19T19:00:00Z','2027-02-20T07:00:00Z','2027-02-21T18:00:00Z']::timestamptz[],array['BMW M2','Clio','GR86','MX-5']::text[]),
  ('gt-endurance-series-by-simucube:2027-02-23','gt-endurance-series-by-simucube',2027,'2027-02-23','Mount Panorama Circuit',array['2027-02-27T09:00:00Z','2027-02-27T19:00:00Z','2027-02-28T17:00:00Z']::timestamptz[],array['GT3']::text[]),
  ('imsa-endurance-series:2027-02-23','imsa-endurance-series',2027,'2027-02-23','Road America - Full Course',array['2027-02-27T02:00:00Z','2027-02-27T07:00:00Z','2027-02-27T18:00:00Z','2027-02-28T14:00:00Z']::timestamptz[],array['GTP','LMP2','GT3']::text[]),
  ('production-endurance-challenge:2027-02-23','production-endurance-challenge',2027,'2027-02-23','Charlotte Motor Speedway - Roval 2025',array['2027-02-26T19:00:00Z','2027-02-27T07:00:00Z','2027-02-28T18:00:00Z']::timestamptz[],array['BMW M2','Clio','GR86','MX-5']::text[]),
  ('global-endurance-tour:2027-03-02','global-endurance-tour',2027,'2027-03-02','Circuit de Spa-Francorchamps - Grand Prix Pits',array['2027-03-06T07:00:00Z','2027-03-06T18:00:00Z','2027-03-07T14:00:00Z']::timestamptz[],array['GTP','LMP2','GT3']::text[]),
  ('gt-endurance-series-by-simucube:2027-03-02','gt-endurance-series-by-simucube',2027,'2027-03-02','Circuit des 24 Heures du Mans - 24 Heures du Mans',array['2027-03-06T09:00:00Z','2027-03-06T19:00:00Z','2027-03-07T17:00:00Z']::timestamptz[],array['GT3']::text[]),
  ('production-endurance-challenge:2027-03-02','production-endurance-challenge',2027,'2027-03-02','Sebring International Raceway - International',array['2027-03-05T19:00:00Z','2027-03-06T07:00:00Z','2027-03-07T18:00:00Z']::timestamptz[],array['BMW M2','Clio','GR86','MX-5']::text[]);

-- Match on edition, series, Amsterdam race week and circuit. Ambiguity fails closed.
create view public.endurance_round_links with (security_invoker=true) as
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
revoke all on public.endurance_round_links from public, anon, authenticated, service_role;

-- Fold legacy hearts, existing slot choices and preview choices into ONE driver per round.
create view public.endurance_round_drivers with (security_invoker=true) as
with people as (
 select p.round_key,p.user_id from public.endurance_round_preferences p
 union select l.round_key,i.user_id from public.endurance_round_links l join public.endurance_iracing_event_interest i on i.catalog_event_id=l.event_id
 union select l.round_key,i.user_id from public.endurance_round_links l join public.endurance_iracing_slot_interest i on i.catalog_event_id=l.event_id
 join public.endurance_iracing_event_slots s on s.id=i.catalog_slot_id and s.active and s.session_start_at>now() and s.session_start_at=any(l.times)
)
select l.round_key,u.user_id,case when p.class_choice=any(l.classes) then p.class_choice end as choice,
  exists(select from unnest(p.starts) t where t>now() and not(t=any(l.times))) or
    (p.class_choice is not null and not(p.class_choice=any(l.classes))) as changed,
  array(select distinct t from unnest(l.times) t where t>now() and (t=any(p.starts) or exists(
    select from public.endurance_iracing_slot_interest i join public.endurance_iracing_event_slots s on s.id=i.catalog_slot_id
    where i.catalog_event_id=l.event_id and i.user_id=u.user_id and s.active and s.session_start_at=t)) order by t) as available
from people u join public.endurance_round_links l using(round_key)
left join public.endurance_round_preferences p using(round_key,user_id);
revoke all on public.endurance_round_drivers from public, anon, authenticated, service_role;

create function public.endurance_round_interest() returns setof jsonb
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

create function public.endurance_save_round_interest(p_key text,p_event uuid,p_interested boolean,p_times timestamptz[],p_class text)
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
revoke all on function public.endurance_round_interest(),public.endurance_save_round_interest(text,uuid,boolean,timestamptz[],text) from public,anon,authenticated,service_role;
grant execute on function public.endurance_round_interest(),public.endurance_save_round_interest(text,uuid,boolean,timestamptz[],text) to authenticated;
-- Only notify eligible recipients. A notification never creates a signup or a Discord message.
create function public.endurance_notify_round_open() returns trigger
language plpgsql security definer set search_path=pg_catalog,public,auth,pg_temp as $$
begin
 if new.iracing_catalog_event_id is null or new.status <> 'registration_open'
    or new.registration_deadline <= now() or new.visibility='hidden' then return new; end if;
 insert into public.endurance_notifications(user_id,event_id,type,title,message,private_path,discord_status)
 select d.user_id,new.id,'invitation','Inschrijving geopend',new.name||' · Schrijf je in als je mee wilt rijden.',
        '/endurance/races/'||new.id,'disabled'
 from public.endurance_round_links l join public.endurance_round_drivers d using(round_key)
 where l.event_id=new.iracing_catalog_event_id and now()<any(l.times)
   and (new.visibility='open' or (new.visibility='invite_only' and d.user_id=any(new.invited_user_ids)))
   and not exists(select from public.endurance_notifications n where n.event_id=new.id and n.user_id=d.user_id and n.type='invitation');
 return new;
end $$;
revoke all on function public.endurance_notify_round_open() from public,anon,authenticated,service_role;
create trigger endurance_notify_round_open after insert or update of status,visibility,invited_user_ids on public.endurance_events
 for each row execute function public.endurance_notify_round_open();
commit;
