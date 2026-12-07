// A job over several working days is ONE job (a "series"): part 1 (the head) plus
// parts 2, 3 … that point at it (assignments.part_of). The job's TOTAL work time is
// stored once, on part 1 (assignments.work_minutes); each part only has its own
// times. Every change re-flows the parts from the job's first start using the
// person's hours, re-using the existing rows in order — so a job never gets more
// parts than it needs and its parts never overlap.
//
// Continued parts FIT AROUND EXISTING WORK: they go into the person's free time —
// their working hours less other attended / office jobs (background ⏱ jobs don't
// block) — in order, from the job's start:
//   fill 'gaps'  (default) a day's part may be split around another job
//                (e.g. 08:30–10:00, then 11:30–12:15);
//   fill 'block' one block per day (the first free gap), the rest the next day.
// Breaks and lunch pause the work inside a part (as before); absences, one-off hours
// and non-working days come from dayInfo.
//
// Pure functions (no DOM, no Supabase) — see tests/unit/series.test.mjs, tests/unit/gaps.test.mjs.
//   part:    { date: 'YYYY-MM-DD', start, end, locked? }   (minutes from midnight)
//   dayInfo: (iso) → { ws, we, breaks: [{ s, e }], busy?: [[s, e]] } | null
//            (null = not working / absent; busy = other attended / office jobs that day)
import { addWork, workBetween, breakMinutes } from './timing.js';
import { toISO, fromISO, addDays } from './dates.js';

const pad = (n) => String(n).padStart(2, '0');
export const fmt = (m) => `${pad(Math.floor(m / 60) % 24)}:${pad(m % 60)}`;
const toMin = (t) => { const [h, m] = String(t).split(':').map(Number); return h * 60 + (m || 0); };
export const daysBetween = (a, b) => Math.round((fromISO(b) - fromISO(a)) / 86400000);
const shift = (iso, n) => toISO(addDays(fromISO(iso), n));

/** Work minutes in one part (less the breaks it pauses for). */
export function partWork(p, dayInfo, pause = true) {
  const info = dayInfo?.(p.date);
  return workBetween(p.start, p.end, pause && info ? info.breaks : [], pause);
}
export const sumWork = (parts, dayInfo, pause = true) => parts.reduce((t, p) => t + partWork(p, dayInfo, pause), 0);

const byTime = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.start - b.start);
/** Merge overlapping [s, e] intervals. */
function merged(list) {
  const out = [];
  for (const [s, e] of [...list].filter(([s0, e0]) => e0 > s0).sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && s <= last[1]) last[1] = Math.max(last[1], e); else out.push([s, e]);
  }
  return out;
}
/** Free gaps in [from, to) once `obstacles` are taken out. */
export function freeGaps(from, to, obstacles) {
  const gaps = [];
  let t = from;
  for (const [s, e] of merged(obstacles)) {
    if (e <= t) continue;
    if (s >= to) break;
    if (s > t) gaps.push([t, Math.min(s, to)]);
    t = Math.max(t, e);
  }
  if (t < to) gaps.push([t, to]);
  return gaps;
}
const skipBreaks = (t, brk) => { let x = t; for (let moved = true; moved;) { moved = false; for (const b of brk) if (b.s <= x && x < b.e) { x = b.e; moved = true; } } return x; };
const trimBreaks = (t, brk, min) => { let x = t; for (let moved = true; moved;) { moved = false; for (const b of brk) if (b.s < x && x <= b.e && b.s > min) { x = b.s; moved = true; } } return x; };

/**
 * Lay `total` work minutes out from `date` at `start` into the person's free time.
 * `fixed` parts (locked by hand) are kept exactly as they are, count towards the total and
 * are worked around. The first part starts at `start` (the time you chose); every other part
 * starts at the person's next free time. `after` ({ date, min }) = no new work before this
 * point (used when re-flowing the parts after an adjusted part).
 * fill: 'gaps' (default) or 'block' (one block per day) — see the top of this file.
 * → [{ date, start, end, work, paused, locked }] in time order
 */
export function planSeries({ date, start = null, total, pause = true, dayInfo, fixed = [], maxDays = 90, fill = 'gaps', after = null, maxPart = null }) {
  const out = fixed.map((p) => {
    const info = dayInfo(p.date);
    const work = workBetween(p.start, p.end, pause && info ? info.breaks : [], pause);
    return { ...p, work, paused: p.end - p.start - work, locked: true };
  });
  let left = Math.max(0, total) - out.reduce((t, p) => t + p.work, 0);
  const cur = after ? { ...after } : { date, min: start };
  let firstPiece = !after && start != null;
  for (let i = 0, iso = date; i < maxDays && left > 0; i++, iso = shift(iso, 1)) {
    if (iso < cur.date) continue;
    const info = dayInfo(iso);
    if (!info) { firstPiece = false; continue; }
    const brk = pause ? info.breaks : [];
    const from = iso === cur.date && cur.min != null ? (firstPiece ? cur.min : Math.max(cur.min, info.ws)) : info.ws;
    let obstacles = [...(info.busy || []), ...out.filter((p) => p.date === iso).map((p) => [p.start, p.end])];
    // the start you chose stands, even if something else is booked then (that shows as a clash)
    if (firstPiece) obstacles = obstacles.filter(([s0, e0]) => !(s0 <= from && e0 > from));
    let placed = false;
    for (const [g0, ge] of freeGaps(from, info.we, obstacles)) {
      let gs = firstPiece && g0 === from ? g0 : skipBreaks(g0, brk);     // a part doesn't start in a break
      // maxPart: no part longer than this (more, shorter parts, e.g. to test fewer pumps at once)
      while (left > 0 && ge > gs && !(fill === 'block' && placed)) {
        const avail = workBetween(gs, ge, brk, pause);
        if (avail <= 0) break;
        firstPiece = false;
        const take = Math.min(left, avail, maxPart || Infinity);
        if (take === left || take < avail) {
          const { end, paused } = addWork(gs, take, brk);
          out.push({ date: iso, start: gs, end, work: take, paused, locked: false });
          left -= take; placed = true;
          gs = skipBreaks(end, brk);
          continue;
        }
        const e = trimBreaks(ge, brk, gs);                                // nor end in one
        out.push({ date: iso, start: gs, end: e, work: avail, paused: breakMinutes(gs, e, brk), locked: false });
        left -= avail; placed = true;
        gs = ge;
      }
      if (left <= 0 || (fill === 'block' && placed)) break;
    }
    firstPiece = false;
  }
  return out.sort(byTime);
}

/**
 * Time other jobs take on day `iso`: [[s, e]] (minutes). Attended and office jobs block;
 * background ⏱ jobs and jobs without times don't. `exclude` = ids of the job's own rows.
 * place(job, iso) → { s, e } | null  (as the planner places jobs: multi-day jobs only in working hours)
 */
export function busyIntervals(jobs, iso, { isBg = () => false, place, exclude = new Set() }) {
  return jobs.filter((j) => !exclude.has(j.id) && j.start_time && !isBg(j))
    .map((j) => place(j, iso)).filter(Boolean)
    .map((p) => [Math.max(0, p.s), Math.min(24 * 60, p.e)]).filter(([a, b]) => b > a);
}

/** A one-day job that runs past the finish, kept as overtime: a single part. */
export const overtimePart = ({ date, start, total, pause = true, dayInfo }) => {
  const info = dayInfo(date);
  const { end, paused } = addWork(start, total, pause && info ? info.breaks : []);
  return [{ date, start, end, work: total, paused, locked: false }];
};

/** Does the job (date, start, total) run past the person's finish that day? */
export function runsPastFinish({ date, start, total, pause = true, dayInfo }) {
  const info = dayInfo(date);
  if (!info || start == null || total == null) return false;
  return addWork(start, total, pause ? info.breaks : []).end > info.we;
}

/** Rows of one job (head + parts, any order) → parts sorted by date with minutes. */
export function partsOf(rows) {
  return [...rows].sort((a, b) => (a.work_date < b.work_date ? -1 : a.work_date > b.work_date ? 1
    : (a.part_of ? 1 : 0) - (b.part_of ? 1 : 0) || String(a.start_time || '').localeCompare(String(b.start_time || ''))))
    .map((r) => {
      const s = r.start_time != null ? toMin(r.start_time) : null;
      let e = r.end_time != null ? toMin(r.end_time) : null;
      if (s != null && e != null && e <= s) e += 24 * 60;
      return { id: r.id, date: r.work_date, start: s, end: e, locked: Boolean(r.part_locked) };
    });
}

/** The job's total work time: stored on part 1, else the sum of its parts. */
export function totalOf(rows, dayInfo, pause = true) {
  const head = rows.find((r) => !r.part_of) || rows[0];
  if (head?.work_minutes != null) return head.work_minutes;
  return sumWork(partsOf(rows).filter((p) => p.start != null && p.end != null), dayInfo, pause);
}

// ------------------------------------------------------------------ changes to a whole job
/** New start and/or total (the job form): re-flow from the (new) first start. Locks are
 *  kept only while the start date stays the same. */
export function editJob({ current = [], date, start, total, pause = true, dayInfo, keepLocks = true, fill = 'gaps', maxPart = null }) {
  const sameStart = current[0] && current[0].date === date;
  const fixed = keepLocks && sameStart ? current.slice(1).filter((p) => p.locked) : [];
  return planSeries({ date, start, total, pause, dayInfo, fixed, fill, maxPart });
}

/** Move the whole job so that part `index` lands on `toDate` (drag-and-drop, date of any
 *  part, copy to another week). All parts shift together and re-flow from the new start. */
export function moveJob({ current, index = 0, toDate, total, pause = true, dayInfo, fill = 'gaps' }) {
  const delta = daysBetween(current[index].date, toDate);
  return planSeries({ date: shift(current[0].date, delta), start: current[0].start, total, pause, dayInfo, fill });
}

/**
 * "Adjust this part only": part `index` gets new times (and is locked). Earlier parts stay
 * as they are. mode 'reflow': the following parts re-flow to keep the total;
 * mode 'lock': the following parts keep their times and the total becomes the new sum.
 * → { parts, total }
 */
export function adjustPart({ current, index, start, end, mode = 'reflow', total, pause = true, dayInfo, fill = 'gaps' }) {
  const tag = (p, role) => ({ ...p, locked: true, _role: role, _was: Boolean(p.locked) });
  const before = current.slice(0, index).map((p) => tag(p, 'before'));
  const me = tag({ ...current[index], start, end }, 'me');
  const after = current.slice(index + 1).map((p) => tag(p, 'after'));
  const fixed = mode === 'lock' ? [...before, me, ...after] : [...before, me];
  const t = mode === 'lock' ? sumWork(fixed, dayInfo, pause) : total;
  // the following parts re-flow from the NEXT working day, into free time — the day you adjusted
  // keeps exactly the times you set (filling the rest of it would undo the adjustment)
  const parts = planSeries({ date: current[0].date, start: current[0].start, total: t, pause, dayInfo, fixed, fill,
    after: mode === 'lock' ? null : { date: shift(me.date, 1), min: null } });
  // the earlier parts were only fixed to keep them in place: they are not "set by hand"
  for (const p of parts) {
    p.locked = p._role === 'me' || p._role === 'after' || (p._role === 'before' && p._was);
    delete p._role; delete p._was;
  }
  return { parts, total: t };
}

/** Remove one part ("This part only"): the rest stay where they are; the total shrinks. */
export function removePart({ current, index, pause = true, dayInfo }) {
  const parts = current.filter((_, i) => i !== index);
  return { parts, total: sumWork(parts, dayInfo, pause) };
}

// ------------------------------------------------------------------ rows to save
/**
 * Turn planned parts into the rows to save, re-using the existing rows in date order
 * (update), adding only what is missing (insert) and removing the rest (delete).
 * `values` are the fields shared by every part. Part 1 carries the total work time,
 * units done and the demand link counts once (on part 1). `shares` = each part's share of the
 * quantity (quantity.js), or null for the full quantity on every part; leave it out to not touch it.
 * → { rows: [{ id?, ...fields }], remove: [ids] }   rows[0] is part 1.
 */
export function diffParts(existing, parts, values, { total = null, shares = undefined } = {}) {
  const old = [...existing];
  const rows = parts.map((p, i) => {
    const row = {
      ...values,
      work_date: p.date, end_date: null,
      start_time: p.start != null ? fmt(p.start) : values.start_time ?? null,
      end_time: p.end != null ? fmt(p.end) : values.end_time ?? null,
      part_locked: Boolean(p.locked),
      work_minutes: i === 0 && parts.length > 1 ? total : null,
    };
    // units done count once, on part 1 (only sent when known, so it is never wiped by accident)
    if (i > 0) row.qty_done = null;
    else if ('qty_done' in values) row.qty_done = values.qty_done ?? null;
    else delete row.qty_done;
    // each part's share of the quantity (quantity spread across the parts, migration 016); null = the full quantity
    if (shares !== undefined) row.part_qty = shares && parts.length > 1 ? shares[i] ?? null : null;
    if (old[i]?.id) row.id = old[i].id;
    return row;
  });
  return { rows, remove: old.slice(parts.length).map((p) => p.id).filter(Boolean) };
}

/** Locked parts that now overlap other work (they stay put: shown as a warning). */
export function lockedClashes(parts, dayInfo) {
  return parts.filter((p) => p.locked && (dayInfo(p.date)?.busy || []).some(([s0, e0]) => s0 < p.end && e0 > p.start));
}

/** Problems with a set of parts (used by the tests and as a last check before saving). */
export function checkParts(parts, { dayInfo, total, pause = true } = {}) {
  const problems = [];
  const sorted = [...parts].sort(byTime);
  sorted.forEach((p, i) => {
    const prev = sorted[i - 1];
    if (prev && prev.date === p.date && prev.end > p.start) problems.push(`parts overlap on ${p.date}`);
    if (p.end <= p.start) problems.push(`empty part on ${p.date}`);
    const info = dayInfo?.(p.date);
    if (dayInfo && !p.locked && !info) problems.push(`part on a non-working day ${p.date}`);
    if (!p.locked && i > 0 && (info?.busy || []).some(([s0, e0]) => s0 < p.end && e0 > p.start)) problems.push(`part on ${p.date} ${fmt(p.start)} overlaps other work`);
  });
  if (dayInfo && total != null && parts.length > 1) {
    const sum = sumWork(parts, dayInfo, pause);
    if (sum !== total && !parts.some((p) => p.locked)) problems.push(`work ${sum} ≠ total ${total}`);
    // more parts than needed: the work would fit without the last part
    const last = sorted.at(-1);
    if (sum - partWork(last, dayInfo, pause) >= total && !last.locked) problems.push('more parts than needed');
  }
  return problems;
}

/** "Tue 15:30 to 16:30 → Wed 08:30 to 09:45" */
export function partsText(parts, dayName) {
  return parts.map((p) => `${dayName(p.date)} ${fmt(p.start)} to ${fmt(p.end)}`).join(' → ');
}
