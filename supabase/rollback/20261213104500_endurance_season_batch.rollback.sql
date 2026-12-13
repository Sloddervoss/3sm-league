begin;
-- Restore the prior importer first. Retain the catalog, member preferences and all historical keys.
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
drop function if exists public.endurance_covered_rounds();
drop function public.endurance_apply_season(uuid,jsonb);
notify pgrst,'reload schema';
commit;