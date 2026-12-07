-- =====================================================================
-- Optional clean-up of jobs over several days — run AFTER checking
-- supabase/tests/report_013_parts.sql. Needs migrations 013 and 015.
--
-- Fixes only what is unambiguous (rows marked "clean-up" in the report):
--   1. parts that point at another part → re-pointed at part 1 of their job;
--   2. parts of one job that overlap → one is kept (part 1, else the most recently added
--      part — the old app added a new one on every save); the others are deleted.
--      Two parts on one day that don't overlap are kept (since 015).
-- Everything else in the report ("open + Save") needs the person's hours: open the
-- job in the planner and click Save, and it re-flows from part 1.
--
-- Every change goes through the normal triggers, so it is in History (audit log).
-- The script runs as one transaction: if anything fails, nothing changes.
-- The result lists how many rows each step changed. Safe to run again (then 0, 0).
-- =====================================================================
begin;
create temp table if not exists cleanup_013_result (step text, rows_changed int);
truncate cleanup_013_result;

-- 1. re-point parts at the root part 1 of their job (follows chains of any length)
with recursive up as (
  select a.id, a.part_of as root from public.assignments a where a.part_of is not null
  union all
  select up.id, h.part_of from up join public.assignments h on h.id = up.root where h.part_of is not null
),
roots as (select id, root from up u where not exists (select 1 from public.assignments h where h.id = u.root and h.part_of is not null)),
fixed as (
  update public.assignments a set part_of = r.root
  from roots r where a.id = r.id and a.part_of is distinct from r.root
  returning 1
)
insert into cleanup_013_result select '1. parts re-pointed at part 1', count(*) from fixed;

-- 2. parts of one job that overlap: keep part 1, else the most recently added part
--    (two parts on one day that don't overlap are kept — since 015 a part may fit around other work)
with s as (
  select a.*, coalesce(a.part_of, a.id) as job,
         public.assignment_span(a.work_date, a.start_time, a.end_time, a.end_date) as span
  from public.assignments a
  where a.part_of is not null or exists (select 1 from public.assignments c where c.part_of = a.id)
),
loser as (   -- a part that overlaps a "better" part of the same job
  select distinct r.id from s r join s k on k.job = r.job and k.id <> r.id and k.span && r.span
  where r.part_of is not null
    and ((k.part_of is null) or (k.created_at, k.updated_at, k.id::text) > (r.created_at, r.updated_at, r.id::text))
),
gone as (
  delete from public.assignments a using loser l where a.id = l.id returning 1
)
insert into cleanup_013_result select '2. overlapping parts deleted', count(*) from gone;

commit;   -- the no-overlap guard checks everything here

select * from cleanup_013_result order by step;
