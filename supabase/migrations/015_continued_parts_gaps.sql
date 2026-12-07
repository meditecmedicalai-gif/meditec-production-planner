-- =====================================================================
-- 015 — Continued parts fit around existing work
-- Run in Supabase → SQL Editor AFTER 014. Safe to run again.
--
--  1. app_settings.continued_parts — Settings → Planner, "Continued parts":
--     'gaps'  (default) fill the person's free gaps — a day's part may be split around
--             another job (e.g. 08:30–10:00, then 11:30–12:15);
--     'block' one block per day.
--  2. The guard on jobs over several days changes from "one part per job per day" to
--     "parts of one job never overlap" (two parts on one day are fine when they don't
--     overlap). The "save all parts in one step" function checks the same rule.
--     (013 defines the same, so re-running 013 later keeps this rule.)
-- =====================================================================

alter table public.app_settings add column if not exists continued_parts text not null default 'gaps';
alter table public.app_settings drop constraint if exists app_settings_continued_parts_check;
alter table public.app_settings add constraint app_settings_continued_parts_check check (continued_parts in ('gaps', 'block'));

-- When a row takes place: [start, end) as a timestamp range (no times = the whole day(s)).
create or replace function public.assignment_span(p_date date, p_start time, p_end time, p_end_date date)
returns tsrange language sql immutable set search_path = '' as $$
  select case
    when p_start is null then tsrange(p_date::timestamp, (coalesce(p_end_date, p_date) + 1)::timestamp)
    else tsrange(p_date + p_start,
      case when p_end is null then (coalesce(p_end_date, p_date) + 1)::timestamp
           when p_end_date is not null and p_end_date > p_date then p_end_date + p_end
           when p_end <= p_start then (p_date + 1) + p_end
           else p_date + p_end end)
  end;
$$;

create or replace function public.check_job_parts()
returns trigger language plpgsql set search_path = '' as $$
declare
  k uuid := coalesce(new.part_of, new.id);
begin
  if not exists (select 1 from public.assignments where id = new.id) then return null; end if;  -- deleted since
  if new.part_of is not null and exists (select 1 from public.assignments h where h.id = new.part_of and h.part_of is not null) then
    raise exception 'A continued part must point at part 1 of its job.' using errcode = '23514';
  end if;
  -- parts of one job never overlap (a day may have two parts, e.g. around another job)
  if exists (select 1 from public.assignments a
             where coalesce(a.part_of, a.id) = k and a.id <> new.id
               and public.assignment_span(a.work_date, a.start_time, a.end_time, a.end_date)
                   && public.assignment_span(new.work_date, new.start_time, new.end_time, new.end_date)) then
    raise exception 'Two parts of this job would overlap on % — parts of a job never overlap.', to_char(new.work_date, 'Dy DD Mon')
      using errcode = '23505';
  end if;
  return null;
end;
$$;
drop trigger if exists one_part_per_day on public.assignments;
drop trigger if exists job_parts_dont_overlap on public.assignments;
create constraint trigger job_parts_dont_overlap
  after insert or update of work_date, part_of, start_time, end_time, end_date on public.assignments
  deferrable initially deferred
  for each row when (new.part_of is not null or new.work_minutes is not null)
  execute function public.check_job_parts();

create or replace function public.apply_job_parts(p_rows jsonb, p_remove uuid[] default '{}')
returns uuid language plpgsql security invoker set search_path = '' as $$
declare
  r jsonb;
  i int;
  rec public.assignments;
  v_head uuid;
  v_id uuid;
  n int;
begin
  if not public.is_admin() then
    raise exception 'Only the admin can change the plan.' using errcode = '42501';
  end if;
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 then
    raise exception 'No parts to save.' using errcode = '22023';
  end if;
  for r, i in select e.value, e.ord from jsonb_array_elements(p_rows) with ordinality as e(value, ord) order by e.ord
  loop
    v_id := nullif(r ->> 'id', '')::uuid;
    if v_id is not null then
      select * into rec from public.assignments where id = v_id for update;
      if not found then raise exception 'Part % no longer exists — reload and try again.', v_id using errcode = '40001'; end if;
      rec := jsonb_populate_record(rec, r - 'id' - 'part_of' - 'created_at' - 'created_by');
    else
      rec := jsonb_populate_record(null::public.assignments, r - 'id' - 'part_of');
      rec.id := gen_random_uuid();
      rec.created_at := now();
      rec.updated_at := now();
      rec.created_by := auth.uid();
      rec.any_pump := coalesce(rec.any_pump, false);
      rec.pause_for_breaks := coalesce(rec.pause_for_breaks, true);
      rec.recurring_detached := coalesce(rec.recurring_detached, false);
      rec.part_locked := coalesce(rec.part_locked, false);
    end if;
    if i = 1 then
      rec.part_of := null;
      v_head := rec.id;
    else
      rec.part_of := v_head;
      rec.work_minutes := null;   -- the total lives on part 1
      rec.qty_done := null;       -- units done count once, on part 1
      if v_id is null then rec.recurring_id := null; rec.recurring_date := null; end if;
    end if;
    rec.end_date := null;         -- parts are one day each
    if v_id is not null then
      update public.assignments set
        person_id = rec.person_id, work_date = rec.work_date, pump_model_id = rec.pump_model_id, task_id = rec.task_id,
        qty_target = rec.qty_target, notes = rec.notes, build_type_id = rec.build_type_id, background = rec.background,
        start_time = rec.start_time, end_time = rec.end_time, end_date = rec.end_date, equipment_id = rec.equipment_id,
        any_pump = rec.any_pump, pump_mix = rec.pump_mix, pause_for_breaks = rec.pause_for_breaks, part_of = rec.part_of,
        demand_id = rec.demand_id, todo_id = rec.todo_id, qty_done = rec.qty_done,
        work_minutes = rec.work_minutes, part_locked = rec.part_locked
      where id = rec.id;
    else
      insert into public.assignments select rec.*;
    end if;
  end loop;
  -- parts no longer needed (after re-pointing the others, so nothing else is deleted with them)
  if coalesce(array_length(p_remove, 1), 0) > 0 then
    delete from public.assignments where id = any (p_remove) and id <> v_head;
  end if;
  -- the last check: no two parts of this job overlap
  if exists (select 1 from public.assignments a join public.assignments b
             on coalesce(a.part_of, a.id) = v_head and coalesce(b.part_of, b.id) = v_head and a.id < b.id
             and public.assignment_span(a.work_date, a.start_time, a.end_time, a.end_date)
                 && public.assignment_span(b.work_date, b.start_time, b.end_time, b.end_date)) then
    raise exception 'Two parts of this job would overlap — nothing was saved.' using errcode = '23505';
  end if;
  return v_head;
end;
$$;

-- Grants (repeat in every migration; see README "Updating the database").
grant usage on schema public to authenticated;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant usage, select on all sequences in schema public to authenticated;
grant execute on all functions in schema public to authenticated;
revoke all on all tables in schema public from anon;
revoke execute on function public.apply_job_parts(jsonb, uuid[]) from anon, public;
grant execute on function public.apply_job_parts(jsonb, uuid[]) to authenticated;
revoke insert, update, delete, truncate on public.audit_log from authenticated;

-- Tell the API (PostgREST) about the new column straight away.
notify pgrst, 'reload schema';
