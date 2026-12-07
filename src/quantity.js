// Jobs over several parts: how the job's quantity is counted, "Ends on" jobs turned into parts,
// the person's next free time, and the job form's warnings grouped by type.
//
// "Quantity is" (assignments.qty_mode):
//   'spread' each part counts its share of the quantity (assignments.part_qty), in proportion to the
//            part's work time, rounded to whole pumps, the total unchanged. Default for attended jobs
//            split over several parts: 15 pumps over a 3h and a 6h part are 5 + 10, not 15 + 15.
//   'all'    the same pumps the whole time: every part counts the full quantity (part_qty empty).
//            Default for background ⏱ soak tests.
// qty_target stays the job's total on every part; units done count once (part 1).
//
// Pure functions (no DOM, no Supabase): see tests/unit/quantity.test.mjs.
import { addWork, workBetween } from './timing.js';
import { freeGaps } from './series.js';
import { toISO, fromISO, addDays } from './dates.js';
import { pumpQtys } from './jobs.js';

const shift = (iso, n) => toISO(addDays(fromISO(iso), n));

export const QTY_MODES = { spread: 'Spread across the parts', all: 'All at once, same pumps the whole time' };
/** The job's "Quantity is": its own setting, else background → 'all', attended → 'spread'. */
export const qtyModeOf = (row, bg = false) => (row?.qty_mode === 'all' || row?.qty_mode === 'spread' ? row.qty_mode : bg ? 'all' : 'spread');

/**
 * Share `total` across parts in proportion to `weights` (their work minutes), whole numbers, the sum
 * exactly `total` (largest remainder). `fixed` = { index: share } set by hand: kept as they are, the
 * others share what is left. → shares[] (a fixed total above `total` leaves the others at 0).
 */
export function spreadQty(total, weights, fixed = {}) {
  const n = weights.length;
  const out = new Array(n).fill(0);
  const T = Math.max(0, Math.round(total || 0));
  const isFixed = (i) => fixed[i] != null && fixed[i] !== '' && Number.isFinite(Number(fixed[i]));
  let left = T;
  for (let i = 0; i < n; i++) if (isFixed(i)) { out[i] = Math.max(0, Math.round(Number(fixed[i]))); left -= out[i]; }
  const free = [...Array(n).keys()].filter((i) => !isFixed(i));
  if (left <= 0 || !free.length) return out;
  let w = free.map((i) => Math.max(0, weights[i] || 0));
  if (!w.some(Boolean)) w = w.map(() => 1);              // no work times known: equal shares
  const sumW = w.reduce((a, b) => a + b, 0);
  const raw = w.map((x) => (left * x) / sumW);
  const base = raw.map(Math.floor);
  let rest = left - base.reduce((a, b) => a + b, 0);
  // the largest remainders get one more (ties: the earlier part)
  const order = raw.map((r, k) => [r - base[k], k]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (const [, k] of order) { if (rest <= 0) break; base[k] += 1; rest -= 1; }
  free.forEach((i, k) => { out[i] = base[k]; });
  return out;
}

/** Hand edit of part `index`'s share: kept; the parts not set by hand adjust to keep the total. */
export function editShare({ total, weights, fixed = {}, index, value }) {
  const f = { ...fixed, [index]: Math.max(0, Math.min(Math.round(Number(value) || 0), Math.max(0, total))) };
  // what is set by hand can't exceed the total: earlier hand edits give way to the newest one
  let over = Object.values(f).reduce((a, b) => a + Number(b), 0) - total;
  for (const k of Object.keys(f)) {
    if (over <= 0) break;
    if (Number(k) === index) continue;
    const cut = Math.min(Number(f[k]), over);
    f[k] = Number(f[k]) - cut; over -= cut;
  }
  return { shares: spreadQty(total, weights, f), fixed: f };
}

/** The pumps of a mixed list scaled to `q` of `total` (whole pumps, the sum exactly q). */
export function scaleMix(list, total, q) {
  if (!list.length || !total) return list.map((x) => ({ ...x, qty: 0 }));
  const shares = spreadQty(q, list.map((x) => x.qty));
  return list.map((x, i) => ({ ...x, qty: shares[i] })).filter((x) => x.qty > 0);
}

/**
 * The row as it counts for capacity, the weekly summary, Today and the export: a part of a job whose
 * quantity is spread counts its share (mixed pumps scaled to it); anything else counts as it is.
 */
export function counted(row) {
  if (row?.part_qty == null || row.part_qty === row.qty_target) return row;
  const q = Math.max(0, row.part_qty);
  if (!row.any_pump) return { ...row, qty_target: q, part_qty: null, job_qty: row.qty_target };
  return { ...row, qty_target: q, pump_mix: scaleMix(pumpQtys(row), row.qty_target || 0, q), part_qty: null, job_qty: row.qty_target };
}
/** Does this row count its own quantity? (part 1 always; a later part only when the quantity is spread) */
export const countsQty = (row) => !row.part_of || row.part_qty != null;
/** The part's share, else the job's quantity. */
export const shownQty = (row) => (row.part_qty != null ? row.part_qty : row.qty_target);
/** "6 of 15 (this part)" for a part's share, else "15". */
export const qtyText = (row) => (row.part_qty != null && row.part_qty !== row.qty_target ? `${row.part_qty} of ${row.qty_target} (this part)` : String(row.qty_target));

/**
 * Shares to save for planned `parts` (each with work minutes) of a job: null when the quantity is not
 * spread (one part, 'all', no quantity). `keep` = existing shares (re-flow): kept when there are as
 * many parts as before and they still add up to the total.
 */
export function sharesFor(parts, { total, mode = 'spread', keep = null }) {
  if (mode !== 'spread' || parts.length < 2 || total == null) return null;
  if (keep && keep.length === parts.length && keep.every((x) => x != null) && keep.reduce((a, b) => a + b, 0) === total) return keep;
  return spreadQty(total, parts.map((p) => p.work ?? Math.max(0, (p.end ?? 0) - (p.start ?? 0))));
}

// ------------------------------------------------------------------ "Ends on" jobs → parts
/**
 * Work time of an attended "Ends on" job: the person's working hours from the start (date, start)
 * to the end (endDate, endTime), less breaks when it pauses for them. Non-working days and absences
 * add nothing. This is what the old continuous block took; as parts it fits around other work.
 */
export function endsOnWork({ date, start, endDate, endTime = null, pause = true, dayInfo }) {
  let total = 0;
  for (let iso = date; iso <= endDate; iso = shift(iso, 1)) {
    const info = dayInfo(iso);
    if (!info) continue;
    const s = iso === date && start != null ? Math.max(info.ws, start) : info.ws;
    const e = iso === endDate && endTime != null ? Math.min(info.we, endTime) : info.we;
    if (e > s) total += workBetween(s, e, pause ? info.breaks : [], pause);
  }
  return total;
}

// ------------------------------------------------------------------ next free time
/**
 * The person's next free time at or after (date, start): the first moment not taken by other
 * attended / office work (dayInfo busy), breaks or lunch, within their hours, skipping days off.
 * whole: only a free stretch long enough for `work` minutes (else the first free moment).
 * → { date, start } | null
 */
export function nextFreeStart({ date, start = null, work = 0, pause = true, dayInfo, whole = false, maxDays = 30 }) {
  let fallback = null;
  for (let i = 0, iso = date; i < maxDays; i++, iso = shift(iso, 1)) {
    const info = dayInfo(iso);
    if (!info) continue;
    const from = i === 0 && start != null ? Math.max(start, info.ws) : info.ws;
    const brk = pause ? info.breaks : [];
    for (const [g0, ge] of freeGaps(from, info.we, info.busy || [])) {
      let gs = g0;
      for (let moved = true; moved;) { moved = false; for (const b of info.breaks) if (b.s <= gs && gs < b.e) { gs = b.e; moved = true; } }
      if (ge - gs <= 0) continue;
      fallback ??= { date: iso, start: gs };
      if (!whole || addWork(gs, work, brk).end <= ge) return { date: iso, start: gs };
    }
  }
  return whole ? fallback : null;
}

// ------------------------------------------------------------------ grouped warnings
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "Tue 8, Wed 9, Thu 10 Dec" (the month once per month). */
export function dayList(isos) {
  const days = [...new Set(isos)].sort();
  return days.map((iso, i) => {
    const d = fromISO(iso);
    const next = days[i + 1] && fromISO(days[i + 1]);
    const endOfMonth = !next || next.getMonth() !== d.getMonth();
    return `${WD[d.getDay()]} ${d.getDate()}${endOfMonth ? ` ${MON[d.getMonth()]}` : ''}`;
  }).join(', ');
}
const wd = (iso) => WD[fromISO(iso).getDay()];

/** Order of importance: overlaps and outside hours first, then capacity, then notes. */
export const KIND_ORDER = { overlap: 0, hours: 1, absence: 1, dayoff: 1, capacity: 2, station: 2, equipment: 2, untrained: 3, note: 4 };

/**
 * Warnings → one line per type, most important first: [{ kind, text, details: [] , level }].
 * items: { kind: 'overlap', date, name, at }      → "Overlaps 2 jobs on Tue: Repair 09:00, Assessment 10:45"
 *        { kind: 'capacity', date, name, n, max } → "Test capacity over the limit on Tue 8, Wed 9 Dec (Quality Check 15/7)"
 *        { kind: anything else, text }            → as it is (repeats shown once)
 */
export function groupWarnings(items) {
  const out = [];
  const byKind = new Map();
  for (const it of items) { if (!byKind.has(it.kind)) byKind.set(it.kind, []); byKind.get(it.kind).push(it); }
  const ov = byKind.get('overlap') || [];
  if (ov.length) {
    const seen = new Set();
    const list = ov.filter((o) => { const k = `${o.date}|${o.name}|${o.at}`; if (seen.has(k)) return false; seen.add(k); return true; })
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : String(a.at).localeCompare(String(b.at))));
    const days = [...new Set(list.map((o) => o.date))];
    const jobs = (xs) => xs.map((o) => `${o.name}${o.at ? ` ${o.at}` : ''}`).join(', ');
    const text = days.length === 1
      ? `Overlaps ${list.length} job${list.length === 1 ? '' : 's'} on ${wd(days[0])}: ${jobs(list)}`
      : `Overlaps ${list.length} jobs on ${days.map(wd).join(', ')}: ${days.map((d) => `${wd(d)} ${jobs(list.filter((o) => o.date === d))}`).join('; ')}`;
    out.push({ kind: 'overlap', text, details: list.map((o) => `${dayList([o.date])}: ${o.name}${o.at ? ` at ${o.at}` : ''}`), level: 'warn' });
  }
  const cap = byKind.get('capacity') || [];
  if (cap.length) {
    const peaks = new Map();   // name → the highest n/max
    for (const c of cap) { const cur = peaks.get(c.name); if (!cur || c.n > cur.n) peaks.set(c.name, c); }
    const what = [...peaks.values()].map((c) => (c.seq ? `${c.name}: ${c.n} jobs at once` : `${c.name} ${c.n}/${c.max}`)).join(', ');
    const seen = new Set();
    const details = cap.filter((c) => { const k = `${c.date}|${c.name}|${c.n}|${c.at}`; if (seen.has(k)) return false; seen.add(k); return true; })
      .map((c) => `${dayList([c.date])}: ${c.seq ? `${c.name}, ${c.n} jobs overlap at ${c.at} (one pump at a time)` : `${c.name} ${c.n}/${c.max} at ${c.at}`}`);
    out.push({ kind: 'capacity', text: `Test capacity over the limit on ${dayList(cap.map((c) => c.date))} (${what})`, details, level: 'warn' });
  }
  for (const [kind, list] of byKind) {
    if (kind === 'overlap' || kind === 'capacity') continue;
    for (const t of [...new Set(list.map((x) => x.text))]) out.push({ kind, text: t, details: [], level: kind === 'note' ? 'note' : 'warn' });
  }
  return out.sort((a, b) => (KIND_ORDER[a.kind] ?? 3) - (KIND_ORDER[b.kind] ?? 3));
}

/**
 * Most pumps part `index` can take without going over a limit: the largest q ≤ upTo for which
 * fits(q) is true (fits is monotone: fewer pumps never make it worse). → 0 … upTo
 */
export function maxFitting(upTo, fits) {
  let lo = 0; let hi = Math.max(0, upTo);
  if (fits(hi)) return hi;
  while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (fits(mid)) lo = mid; else hi = mid - 1; }
  return lo;
}

/**
 * "Reduce quantity per day": each part takes at most its room (caps[i]); what doesn't fit moves to
 * the parts with room left, in order. → { shares, left } (left = pumps that fit nowhere)
 */
export function capShares(shares, caps) {
  const out = shares.map((s, i) => Math.min(s, Math.max(0, caps[i] ?? s)));
  let left = shares.reduce((a, b) => a + b, 0) - out.reduce((a, b) => a + b, 0);
  for (let i = 0; i < out.length && left > 0; i++) {
    const room = Math.max(0, (caps[i] ?? out[i]) - out[i]);
    const add = Math.min(room, left);
    out[i] += add; left -= add;
  }
  return { shares: out, left };
}
