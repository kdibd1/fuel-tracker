begin;
-- Fuel Tracker's independent project. A dedicated narrow bridge credential
-- authorizes this aggregate only. No service role or personal-app credentials.
do $$begin
 if (select count(*) from public.fuel_tracker_members where workspace='default')<>2 then raise exception 'Expected exactly two members';end if;
 if has_any_column_privilege('anon','public.vehicles','SELECT') or has_any_column_privilege('anon','public.fill_ups','SELECT') or has_any_column_privilege('anon','public.service_entries','SELECT') then raise exception 'Anonymous history access must remain disabled';end if;
end $$;
create schema fuel_autopilot_private;
revoke all on schema fuel_autopilot_private from public,anon,authenticated,service_role;
create table fuel_autopilot_private.settings(singleton boolean primary key default true check(singleton), token_digest bytea not null check(octet_length(token_digest)=32));
alter table fuel_autopilot_private.settings enable row level security;
revoke all on fuel_autopilot_private.settings from public,anon,authenticated,service_role;
create function fuel_autopilot_private.authorized() returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from fuel_autopilot_private.settings
 where token_digest=sha256(convert_to(coalesce(current_setting('request.headers',true)::jsonb->>'x-autopilot-token',''),'UTF8')))
 and length(coalesce(current_setting('request.headers',true)::jsonb->>'x-autopilot-token',''))=64;
$$;
revoke all on function fuel_autopilot_private.authorized() from public,anon,authenticated,service_role;
create function fuel_autopilot_private.summary() returns jsonb language plpgsql stable security definer set search_path='' as $$
declare year_start date:=date_trunc('year',timezone('Australia/Brisbane',now()))::date; today_date date:=timezone('Australia/Brisbane',now())::date; result jsonb;
begin
 if not fuel_autopilot_private.authorized() then raise exception 'Bridge access denied' using errcode='42501';end if;
 select coalesce(jsonb_agg(jsonb_build_object(
   'fuelId',v.id,'rego',v.rego,'name',coalesce(v.nickname,v.rego),
   'odometer',(select max(x.odometer_km) from public.fill_ups x where x.workspace='default' and x.vehicle_id=v.id and x.odometer_km>=0),
   'lastFill',(select max(x.fill_date) from public.fill_ups x where x.workspace='default' and x.vehicle_id=v.id),
   'periods',jsonb_build_array(jsonb_build_object('from',year_start,'to',today_date,'spendCents',coalesce((select sum(round(f.litres*f.price_per_litre*100)) from public.fill_ups f where f.workspace='default' and f.vehicle_id=v.id and f.fill_date between year_start and today_date),0),'distance',coalesce((select sum(f.distance_km) from public.fill_ups f where f.workspace='default' and f.vehicle_id=v.id and f.fill_date between year_start and today_date),0),'count',(select count(*) from public.fill_ups f where f.workspace='default' and f.vehicle_id=v.id and f.fill_date between year_start and today_date)))
 ) order by v.id),'[]'::jsonb) into result from public.vehicles v where v.workspace='default';
 if jsonb_array_length(result)>100 then raise exception 'Unexpected vehicle count';end if;
 return jsonb_build_object('version',1,'asOf',now(),'vehicles',result);
end $$;
revoke all on function fuel_autopilot_private.summary() from public,anon,authenticated,service_role;
grant usage on schema fuel_autopilot_private to anon;
grant execute on function fuel_autopilot_private.summary() to anon;
create function public.autopilot_fuel_projection_v1() returns jsonb language sql stable security invoker set search_path='' as $$ select fuel_autopilot_private.summary(); $$;
revoke all on function public.autopilot_fuel_projection_v1() from public,anon,authenticated,service_role;
grant execute on function public.autopilot_fuel_projection_v1() to anon;
-- No token digest is set here. The coordinated, reviewed rollout sets it
-- from the personal project's newly-generated Vault secret (hash only).
commit;
