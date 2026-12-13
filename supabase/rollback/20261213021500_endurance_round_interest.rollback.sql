begin;
-- Refuse destructive teardown if anyone has saved preferences. Revert UI first.
do $$ begin if exists(select from public.endurance_round_preferences) then raise exception 'Export and preserve member preferences before teardown'; end if; end $$;
drop trigger endurance_notify_round_open on public.endurance_events;
drop function public.endurance_notify_round_open();
drop function public.endurance_save_round_interest(text,uuid,boolean,timestamptz[],text);
drop function public.endurance_round_interest();
drop view public.endurance_round_drivers;
drop view public.endurance_round_links;
drop table public.endurance_round_preferences;
drop table public.endurance_interest_rounds;
commit;
