-- =====================================================================
-- Report: attended jobs with an end date ("Runs over several days", "Ends on") that still run as
-- ONE continuous block. Read-only. Run in Supabase, SQL Editor, after migration 016.
-- No rows = nothing to convert.
--
-- Since 016 the planner turns an attended job with an end date into parts that fit around the
-- person's other jobs. Jobs saved before that are still one block, which sits on top of their
-- other work. For each row:
--   open the job in the planner (the day in "starts"), check "Where the parts will land",
--   and click "Convert to parts". A notice offers Undo.
-- Background jobs (soak tests) with an end date are fine as one block and are not listed.
--
-- Columns: overlaps = how many of the person's other attended / office jobs it sits on top of.
-- =====================================================================
with ends_on as (
  select a.*
  from public.assignments a
  left join public.tasks t on t.id = a.task_id
  where a.end_date > a.work_date
    and a.start_time is not null
    and a.part_of is null
    and not coalesce(a.background, t.is_background, false)
)
select
  pe.name as person,
  t.name as task,
  coalesce(m.name, case when e.any_pump then 'Several pumps' end) as pump_model,
  e.qty_target as quantity,
  to_char(e.work_date, 'Dy DD Mon YYYY') || ' ' || to_char(e.start_time, 'HH24:MI') as starts,
  to_char(e.end_date, 'Dy DD Mon YYYY') || coalesce(' ' || to_char(e.end_time, 'HH24:MI'), '') as ends,
  e.end_date - e.work_date + 1 as calendar_days,
  (select count(*) from public.assignments o
     left join public.tasks ot on ot.id = o.task_id
    where o.person_id = e.person_id and o.id <> e.id
      and o.start_time is not null
      and not coalesce(o.background, ot.is_background, false)
      and public.assignment_span(o.work_date, o.start_time, o.end_time, o.end_date)
          && public.assignment_span(e.work_date, e.start_time, e.end_time, e.end_date)) as overlaps,
  case when e.end_date < current_date then 'in the past: leave as it is, or convert for the record'
       else 'open the job and click "Convert to parts"' end as what_to_do,
  e.id as job_id
from ends_on e
left join public.people pe on pe.id = e.person_id
left join public.tasks t on t.id = e.task_id
left join public.pump_models m on m.id = e.pump_model_id
order by e.work_date, pe.name;
