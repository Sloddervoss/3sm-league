-- Disposable, empty local cluster only. Run psql -X -v ON_ERROR_STOP=1 -f ...
do $$ begin if current_database() <> 'race_interest_lab' then raise exception 'isolated lab only'; end if; end $$;
create role authenticated; create role anon; create role service_role;
alter default privileges in schema public grant execute on functions to authenticated,anon,service_role;
alter default privileges in schema public grant all on tables to authenticated,anon,service_role;
create table endurance_events(id uuid primary key,iracing_catalog_event_id uuid,name text,status text,visibility text,registration_deadline timestamptz,invited_user_ids uuid[]);
create table endurance_notifications(user_id uuid,event_id uuid,type text,title text,message text,private_path text,discord_status text);
create schema auth;
create table auth.users(id uuid primary key);
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
create function public.is_endurance_manager(uuid) returns boolean language sql stable as $$ select $1='00000000-0000-0000-0000-000000000003'::uuid $$;
create table public.public_profiles(user_id uuid,iracing_name text,display_name text);
create table public.endurance_iracing_events(id uuid primary key,source_key text,team_event boolean,active boolean,availability_status text,circuit text,local_class_ids text[],event_end_date date);
create table public.endurance_iracing_event_slots(id uuid primary key,catalog_event_id uuid,session_start_at timestamptz,active boolean);
create table public.endurance_iracing_event_interest(catalog_event_id uuid,user_id uuid);
create table public.endurance_iracing_slot_interest(catalog_event_id uuid,catalog_slot_id uuid,user_id uuid,unique(catalog_slot_id,user_id));
CREATE OR REPLACE FUNCTION public.endurance_set_iracing_slot_interest(
  p_catalog_slot_id UUID,
  p_interested BOOLEAN
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_catalog_event_id UUID;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Permission denied' USING ERRCODE = '42501';
  END IF;

  SELECT slot.catalog_event_id
  INTO v_catalog_event_id
  FROM public.endurance_iracing_event_slots AS slot
  JOIN public.endurance_iracing_events AS event ON event.id = slot.catalog_event_id
  WHERE slot.id = p_catalog_slot_id
    AND slot.session_start_at > clock_timestamp()
    AND slot.active
    AND event.active;

  IF v_catalog_event_id IS NULL THEN
    RAISE EXCEPTION 'Onbekend of inactief iRacing-timeslot' USING ERRCODE = '22023';
  END IF;

  IF p_interested THEN
    INSERT INTO public.endurance_iracing_slot_interest (
      catalog_event_id,
      catalog_slot_id,
      user_id
    )
    VALUES (v_catalog_event_id, p_catalog_slot_id, v_user_id)
    ON CONFLICT (catalog_slot_id, user_id) DO NOTHING;
  ELSE
    DELETE FROM public.endurance_iracing_slot_interest
    WHERE catalog_slot_id = p_catalog_slot_id
      AND user_id = v_user_id;
  END IF;
END;
$$;
insert into auth.users select ('00000000-0000-0000-0000-00000000000'||n)::uuid from generate_series(1,3) n;
insert into public_profiles select id,'Driver '||right(id::text,1),null from auth.users;
