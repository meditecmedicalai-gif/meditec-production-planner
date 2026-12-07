// Jobs over several days, against the database: load a whole job, the person's
// working days ahead, save all parts in one step (apply_job_parts, migration 013),
// undo. The planning itself is in series.js (pure, unit-tested).
import { supabase } from './supabase.js';
import { makeHours } from './hours.js';
import { dayInfoFrom, placeJob } from './timing.js';
import { isBackground } from './jobs.js';
import { toISO, fromISO, addDays, fmtDayShort } from './dates.js';
import { partsOf, totalOf, diffParts, planSeries, moveJob, partsText, busyIntervals, editJob, lockedClashes, fmt } from './series.js';
import { toast, reportError } from './ui.js';
import { qtyModeOf, sharesFor } from './quantity.js';

/**
 * Shares of the quantity for a job's re-flowed `parts` (quantity spread across the parts): the
 * existing shares when the job keeps as many parts, else shared out by work time again.
 * undefined before migration 016 (nothing to save).
 */
export function reflowShares(ctx, rows, parts) {
  const head = rows.find((r) => !r.part_of) || rows[0];
  if (!head || !('part_qty' in head)) return undefined;
  const byId = new Map(rows.map((r) => [r.id, r]));
  const keep = partsOf(rows).map((p) => byId.get(p.id)?.part_qty ?? null);
  return sharesFor(parts, { total: head.qty_target, mode: qtyModeOf(head, ctx.isBg ? ctx.isBg(head) : isBackground(head, ctx.taskById?.get(head.task_id))), keep });
}

/** Fields shared by every part of a job (applied to all parts on every save). */
export const SHARED = ['person_id', 'task_id', 'pump_model_id', 'any_pump', 'pump_mix', 'build_type_id', 'qty_target', 'notes',
  'background', 'equipment_id', 'pause_for_breaks', 'demand_id', 'todo_id', 'qty_mode'];
export const pickShared = (row) => Object.fromEntries(SHARED.filter((k) => k in row).map((k) => [k, row[k]]));

/** Is this row part of a job over several days? (needs the loaded week or part rows) */
export const isSeriesRow = (ctx, a) => Boolean(a?.part_of || [...(ctx.partRows || []), ...(ctx.assignments || [])].some((x) => x.part_of === a?.id));

/** Every row of the job `a` belongs to (part 1 + parts), sorted by date. */
export async function loadJobRows(a) {
  const key = a.part_of || a.id;
  const { data, error } = await supabase.from('assignments').select('*').or(`id.eq.${key},part_of.eq.${key}`);
  if (error) return { error };
  const rows = (data || []).sort((x, y) => (x.work_date < y.work_date ? -1 : x.work_date > y.work_date ? 1 : (x.part_of ? 1 : 0) - (y.part_of ? 1 : 0)));
  return { rows };
}

/**
 * dayInfo(iso) for a person from `from` onwards: their hours, breaks, absences and one-off hours
 * for the next `days` days, and `busy` — the time their OTHER attended / office jobs take
 * (background ⏱ jobs don't block). `exclude` = ids of the job's own rows (left out of busy).
 */
export async function dayInfoFor(ctx, personId, from, { days = 60, exclude = [] } = {}) {
  const until = toISO(addDays(fromISO(from), days));
  const dayBefore = toISO(addDays(fromISO(from), -1));
  const [ab, dh, jobs] = await Promise.all([
    supabase.from('absences').select('person_id, start_date, end_date').eq('person_id', personId).lte('start_date', until).gte('end_date', from),
    supabase.from('person_day_hours').select('*').eq('person_id', personId).gte('work_date', from).lte('work_date', until).then((x) => (x.error ? { data: [] } : x)),
    supabase.from('assignments').select('id, person_id, task_id, work_date, start_time, end_time, end_date, background, part_of')
      .eq('person_id', personId).lte('work_date', until).or(`work_date.gte.${dayBefore},end_date.gte.${from}`)
      .then((x) => (x.error ? { data: [] } : x)),
  ]);
  const absences = [...(ab.data || []), ...(ctx.absences || []).filter((x) => x.person_id === personId)];
  const hrs = makeHours({ patterns: ctx.patterns || [], patternDays: ctx.patternDays || [], personPatterns: ctx.personPatterns || [],
    dayHours: [...(ctx.dayHours || []).filter((x) => x.person_id !== personId || x.work_date < from), ...(dh.data || [])], settings: ctx.hours });
  const absentOn = (p, iso) => absences.some((x) => x.start_date <= iso && x.end_date >= iso);
  const base = dayInfoFrom(hrs.forDay, absentOn, personId);
  const isBg = (j) => isBackground(j, ctx.taskById?.get(j.task_id));
  const place = (j, iso) => placeJob(j, iso, { hoursFor: hrs.forDay, isBg, absentOn });
  const skip = new Set(exclude);
  const list = jobs.data || [];
  return (iso) => {
    const info = base(iso);
    return info && { ...info, busy: busyIntervals(list, iso, { isBg, place, exclude: skip }) };
  };
}

/** The same, from what the planner has loaded (instant; for the live preview in the form). */
export function quickDayInfo(ctx, personId, exclude = []) {
  const base = dayInfoFrom((p, d) => ctx.hoursFor(p, d), (p, d) => Boolean(ctx.absenceOn(p, d)), personId);
  const skip = new Set(exclude);
  const mine = (ctx.assignments || []).filter((a) => a.person_id === personId);
  return (iso) => {
    const info = base(iso);
    return info && { ...info, busy: busyIntervals(mine, iso, { isBg: (j) => ctx.isBg(j), place: (j, d) => (ctx.place ? ctx.place(j, d) : null), exclude: skip }) };
  };
}

const NEW_COLUMNS = ['work_minutes', 'part_locked', 'part_qty', 'qty_mode'];
/**
 * Save a job's parts in one step. rows[0] is part 1; rows with an id are updated,
 * rows without are added; `remove` ids are deleted. → { headId } or { error }.
 * Before migration 013 (no apply_job_parts): one request at a time, same result.
 */
export async function saveParts({ rows, remove = [] }) {
  const { data, error } = await supabase.rpc('apply_job_parts', { p_rows: rows, p_remove: remove });
  if (!error) return { headId: data };
  if (!/apply_job_parts|PGRST202|function/i.test(`${error.code} ${error.message}`)) return { error };
  // fallback (before 013)
  const strip = (r) => Object.fromEntries(Object.entries(r).filter(([k]) => !NEW_COLUMNS.includes(k) && k !== 'id'));
  let headId = rows[0].id;
  if (headId) {
    const { error: e } = await supabase.from('assignments').update({ ...strip(rows[0]), part_of: null }).eq('id', headId);
    if (e) return { error: e };
  } else {
    const { data: one, error: e } = await supabase.from('assignments').insert({ ...strip(rows[0]), part_of: null }).select('id').single();
    if (e) return { error: e };
    headId = one.id;
  }
  for (const r of rows.slice(1)) {
    const body = { ...strip(r), part_of: headId, qty_done: null };
    const { error: e } = r.id ? await supabase.from('assignments').update(body).eq('id', r.id) : await supabase.from('assignments').insert(body);
    if (e) return { error: e };
  }
  if (remove.length) {
    const { error: e } = await supabase.from('assignments').delete().in('id', remove.filter((id) => id !== headId));
    if (e) return { error: e };
  }
  return { headId };
}

/** Put a job back exactly as it was (`before` = its rows before the change; [] = it didn't exist). */
export async function restoreJob(before, headId) {
  const { rows: now = [] } = headId ? await loadJobRows({ id: headId }) : { rows: [] };
  if (!before.length) {
    const ids = now.map((r) => r.id);
    if (!ids.length) return true;
    const { error } = await supabase.from('assignments').delete().in('id', ids);
    return !reportError(error, 'Undo');
  }
  const still = new Set(now.map((r) => r.id));
  const sorted = [...before].sort((x, y) => (x.part_of ? 1 : 0) - (y.part_of ? 1 : 0) || (x.work_date < y.work_date ? -1 : 1));
  const rows = sorted.map((r) => {
    const { created_at: _c, updated_at: _u, created_by: _b, updated_by: _ub, part_of: _p, ...rest } = r;
    if (!still.has(r.id)) delete rest.id;   // deleted by the change: added back
    return rest;
  });
  const remove = now.filter((r) => !before.some((b) => b.id === r.id)).map((r) => r.id);
  const { error } = await saveParts({ rows, remove });
  return !reportError(error, 'Undo');
}

export const FILL_TEXT = { gaps: 'fitted into free time', block: 'one block per day' };
/** "Split into 3 parts (fitted into free time): Tue 15:00 to 16:30 → Wed 10:45 to 12:30 → Wed 13:00 to 13:30" */
export const splitText = (parts, fill = 'gaps') => `Split into ${parts.length} parts (${FILL_TEXT[fill] || FILL_TEXT.gaps}): ${partsText(parts, dayName)}`;
const dayName = (iso) => fmtDayShort(fromISO(iso)).split(' ')[0];

/** A toast with actions (Undo · Edit …). */
export function actionToast(message, actions, type = 'success') {
  toast(message, type, actions);
}

/**
 * Move a whole job so that the dragged part `a` lands on `toDate` (optionally for another
 * person). All parts shift together and re-flow from the new start. → { ok, before, headId, parts }
 */
export async function moveWholeJob(ctx, a, { toDate, personId, mode = 'continue', fill = 'gaps' }) {
  const { rows, error } = await loadJobRows(a);
  if (reportError(error, 'Moving')) return { ok: false };
  const head = rows.find((r) => !r.part_of) || rows[0];
  const pid = personId || head.person_id;
  const current = partsOf(rows);
  const index = Math.max(0, current.findIndex((p) => p.id === a.id));
  const values = { ...pickShared(head), person_id: pid, qty_done: head.qty_done ?? null };
  let parts;
  let total = null;
  const delta = Math.round((fromISO(toDate) - fromISO(current[index].date)) / 86400000);
  const newStart = toISO(addDays(fromISO(current[0].date), delta));
  const overtimeOne = mode === 'overtime' && rows.length === 1;
  if (head.start_time && head.end_time && !head.end_date && !ctx.isBg?.(head) && !overtimeOne) {
    const dayInfo = await dayInfoFor(ctx, pid, newStart < current[0].date ? newStart : current[0].date, { exclude: rows.map((r) => r.id) });
    const pause = head.pause_for_breaks !== false;
    total = totalOf(rows, dayInfo, pause);
    if (total > 0) parts = moveJob({ current, index, toDate, total, pause, dayInfo, fill });
  }
  if (!parts) {
    // untimed, background, "Ends on" or overtime job: shift its dates, nothing to re-flow
    const body = { person_id: pid, work_date: newStart, end_date: head.end_date ? toISO(addDays(fromISO(head.end_date), delta)) : null };
    const { error: e } = await supabase.from('assignments').update(body).eq('id', head.id);
    if (reportError(e, 'Moving')) return { ok: false };
    return { ok: true, before: rows, headId: head.id, parts: null };
  }
  const { rows: out, remove } = diffParts(rows, parts, values, { total, shares: reflowShares(ctx, rows, parts) });
  const res = await saveParts({ rows: out, remove });
  if (reportError(res.error, 'Moving')) return { ok: false };
  return { ok: true, before: rows, headId: res.headId, parts };
}

/** A copy of a whole job starting `days` later (Copy last week), re-flowed with the person's hours. */
export async function copyWholeJob(ctx, rows, days, { fill = 'gaps' } = {}) {
  const head = rows.find((r) => !r.part_of) || rows[0];
  const current = partsOf(rows);
  const toDate = toISO(addDays(fromISO(current[0].date), days));
  const values = { ...pickShared(head), qty_done: null };
  const dayInfo = await dayInfoFor(ctx, head.person_id, toDate);
  const pause = head.pause_for_breaks !== false;
  const total = totalOf(rows, dayInfo, pause);
  const parts = planSeries({ date: toDate, start: current[0].start, total, pause, dayInfo, fill });
  if (!parts.length) return { skipped: true };
  const { rows: out } = diffParts([], parts, values, { total, shares: reflowShares(ctx, rows, parts) });
  return saveParts({ rows: out });
}

/**
 * Something was added, moved or lengthened on `personId`'s days `dates`: re-flow their OTHER jobs'
 * continued parts that now overlap other work, so parts never overlap. Locked parts ("Adjust this
 * part only") stay put and are reported. `except` = head id of a job not to touch (the one just saved).
 * → { moved: [{ headId, before, parts, name }], locked: [{ name, part }] }
 */
export async function reflowAround(ctx, personId, dates, { except = null, fill = 'gaps' } = {}) {
  const out = { moved: [], locked: [] };
  if (!personId || !dates?.length) return out;
  const from = [...dates].sort()[0]; const to = [...dates].sort().at(-1);
  const { data, error } = await supabase.from('assignments').select('id, part_of').eq('person_id', personId)
    .gte('work_date', from).lte('work_date', to).not('part_of', 'is', null);
  if (error || !data?.length) return out;
  const heads = [...new Set(data.map((r) => r.part_of))].filter((id) => id && id !== except);
  for (const headId of heads) {
    const { rows } = await loadJobRows({ id: headId });
    if (!rows?.length) continue;
    const head = rows.find((r) => !r.part_of) || rows[0];
    const current = partsOf(rows);
    const dayInfo = await dayInfoFor(ctx, personId, current[0].date, { exclude: rows.map((r) => r.id) });
    const name = ctx.taskById?.get(head.task_id)?.name || 'Job';
    for (const p of lockedClashes(current, dayInfo)) out.locked.push({ name, part: p });
    const clash = current.slice(1).some((p) => !p.locked && (dayInfo(p.date)?.busy || []).some(([s0, e0]) => s0 < p.end && e0 > p.start));
    if (!clash) continue;
    const pause = head.pause_for_breaks !== false;
    const total = totalOf(rows, dayInfo, pause);
    const parts = editJob({ current, date: current[0].date, start: current[0].start, total, pause, dayInfo, fill });
    const { rows: save, remove } = diffParts(rows, parts, { ...pickShared(head), qty_done: head.qty_done ?? null }, { total, shares: reflowShares(ctx, rows, parts) });
    const res = await saveParts({ rows: save, remove });
    if (res.error) { reportError(res.error, 'Re-flowing'); continue; }
    out.moved.push({ headId: res.headId, before: rows, parts, name });
  }
  return out;
}

/** Notice after a re-flow of other jobs (with Undo); locked parts that now overlap are warned about. */
export function reflowNotice(r, onUndo) {
  if (r.moved.length) {
    const what = r.moved.map((m) => `${m.name} → ${partsText(m.parts.slice(1), dayName)}`).join('; ');
    toast(`Moved ${r.moved.length === 1 ? 'a continued job' : `${r.moved.length} continued jobs`} to fit around this: ${what}.`, 'success', [{
      label: 'Undo', onClick: async () => { for (const m of r.moved) await restoreJob(m.before, m.headId); onUndo?.(); },
    }]);
  }
  for (const l of r.locked) {
    toast(`⚠ ${l.name}: the part set by hand on ${dayName(l.part.date)} ${fmt(l.part.start)} to ${fmt(l.part.end)} now overlaps other work: adjust it by hand.`, 'warn');
  }
}
