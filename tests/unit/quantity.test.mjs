// Multi-day jobs: "Ends on" jobs as parts, quantity across parts, grouped warnings, next free time.
// Run: npm run test:unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSeries, checkParts, fmt, diffParts } from '../../src/series.js';
import { spreadQty, editShare, sharesFor, counted, countsQty, endsOnWork, nextFreeStart, groupWarnings, dayList, capShares, maxFitting, qtyModeOf } from '../../src/quantity.js';
import { capacityConfig, capacityForDay } from '../../src/capacity.js';
import { computeSummary } from '../../src/summaryModel.js';
import { placeJob } from '../../src/timing.js';

// Mon–Fri 08:30–16:30, break 10:30–10:45, lunch 12:30–13:00. 2026-12-08 is a Tuesday.
const H = (m) => { const [a, b] = m.split(':').map(Number); return a * 60 + b; };
const STD = { ws: H('08:30'), we: H('16:30'), breaks: [{ s: H('10:30'), e: H('10:45') }, { s: H('12:30'), e: H('13:00') }] };
const weekday = (iso) => { const d = new Date(`${iso}T12:00:00`).getDay(); return d !== 0 && d !== 6; };
const days = ({ busy = {}, off = [] } = {}) => (iso) => {
  if (!weekday(iso) || off.includes(iso)) return null;
  return { ...STD, busy: (busy[iso] || []).map(([a, b]) => [H(a), H(b)]) };
};
const show = (parts) => parts.map((p) => `${p.date} ${fmt(p.start)}-${fmt(p.end)}`);
const TUE = '2026-12-08', WED = '2026-12-09', THU = '2026-12-10', FRI = '2026-12-11', MON = '2026-12-14';
// the user's case: recurring Repair 09:00–10:30 and Assessment 10:45–13:00 on Wed and Thu
const REPAIR_ASSESS = { [WED]: [['09:00', '10:30'], ['10:45', '13:00']], [THU]: [['09:00', '10:30'], ['10:45', '13:00']] };

// ------------------------------------------------------------------ "Ends on" → parts
test('attended job with an end date becomes parts in free gaps (no overlaps with other work)', () => {
  const di = days({ busy: REPAIR_ASSESS });
  // Simplex Quality Testing ×15, Tue 13:30 to Thu 17:00
  const total = endsOnWork({ date: TUE, start: H('13:30'), endDate: THU, endTime: H('17:00'), dayInfo: di });
  // Tue 13:30–16:30 = 180; Wed and Thu 08:30–16:30 less 45 min breaks = 435 each
  assert.equal(total, 180 + 435 + 435);
  const parts = planSeries({ date: TUE, start: H('13:30'), total, dayInfo: di });
  assert.deepEqual(show(parts).slice(0, 5), [`${TUE} 13:30-16:30`, `${WED} 08:30-09:00`, `${WED} 13:00-16:30`, `${THU} 08:30-09:00`, `${THU} 13:00-16:30`]);
  assert.deepEqual(checkParts(parts, { dayInfo: di, total }), [], 'no overlaps, nothing on top of Repair or Assessment');
  for (const p of parts) for (const [s, e] of di(p.date).busy) assert.ok(!(s < p.end && e > p.start), `${p.date} ${fmt(p.start)} overlaps other work`);
  assert.ok(parts.at(-1).date > THU, 'the work that no longer fits Wed / Thu continues on the next working day');
  assert.equal(parts.reduce((t, p) => t + p.work, 0), total, 'the work time is unchanged');
});

test('background job with an end date stays one continuous block', () => {
  const job = { id: 'soak', person_id: 'p', work_date: TUE, start_time: '13:30', end_time: '17:00', end_date: THU, background: true };
  const opts = { hoursFor: () => ({ works: true, start: '08:30', end: '16:30' }), isBg: () => true };
  const wed = placeJob(job, WED, opts);
  assert.ok(wed.s <= 0 && wed.e >= 24 * 60, 'Wed: all day, through the night (not cut to working hours)');
  assert.equal(qtyModeOf(job, true), 'all', 'background soak test: all at once by default');
  assert.equal(qtyModeOf({}, false), 'spread', 'attended: spread by default');
});

test('"Ends on" work time skips absences and days off', () => {
  const di = days({ off: [WED] });
  assert.equal(endsOnWork({ date: TUE, start: H('13:30'), endDate: THU, endTime: H('12:00'), dayInfo: di }), 180 + (H('12:00') - H('08:30') - 15));
});

// ------------------------------------------------------------------ quantity across parts
test('quantity spread by work time, whole pumps, total unchanged', () => {
  // 15 pumps over 1050 min: Tue 3h → 2.57, the 30-min slivers → 0.43 … rounded, the largest remainders first
  assert.deepEqual(spreadQty(15, [180, 30, 210, 30, 210, 390]), [3, 0, 3, 0, 3, 6]);
  assert.equal(spreadQty(15, [180, 30, 210, 30, 210, 390]).reduce((a, b) => a + b, 0), 15);
  assert.deepEqual(spreadQty(15, [180, 360]), [5, 10]);
  assert.deepEqual(spreadQty(7, [60, 60, 60]), [3, 2, 2], 'the remainder goes to the earliest part on a tie');
  assert.deepEqual(spreadQty(2, [10, 10, 10, 10]), [1, 1, 0, 0]);
  assert.deepEqual(spreadQty(0, [60, 60]), [0, 0]);
  for (let t = 0; t <= 40; t++) assert.equal(spreadQty(t, [37, 113, 5, 240]).reduce((a, b) => a + b, 0), t);
});

test('manual share edit: kept; the others adjust to keep the total', () => {
  const w = [180, 360, 360];
  assert.deepEqual(spreadQty(15, w), [3, 6, 6]);
  const a = editShare({ total: 15, weights: w, index: 1, value: 9 });
  assert.deepEqual(a.shares, [2, 9, 4]);
  assert.equal(a.shares.reduce((x, y) => x + y, 0), 15);
  const b = editShare({ total: 15, weights: w, fixed: a.fixed, index: 0, value: 5 });
  assert.deepEqual(b.shares, [5, 9, 1], 'both edits kept, the last part takes the rest');
  const c = editShare({ total: 15, weights: w, fixed: b.fixed, index: 2, value: 12 });
  assert.equal(c.shares.reduce((x, y) => x + y, 0), 15, 'never more than the total');
  assert.equal(c.shares[2], 12);
  // re-flow keeps the shares while there are as many parts and they add up
  const parts = [{ work: 100 }, { work: 50 }, { work: 50 }];
  assert.deepEqual(sharesFor(parts, { total: 15, keep: [5, 9, 1] }), [5, 9, 1]);
  assert.deepEqual(sharesFor(parts.slice(0, 2), { total: 15, keep: [5, 9, 1] }), [10, 5], 'fewer parts: shared by work time again');
  assert.equal(sharesFor(parts, { total: 15, mode: 'all' }), null);
  assert.equal(sharesFor([{ work: 60 }], { total: 15 }), null, 'one part: the full quantity');
  // saved on each row; null = the full quantity
  const { rows } = diffParts([], [{ date: TUE, start: 600, end: 700 }, { date: WED, start: 510, end: 600 }], { qty_target: 15 }, { total: 190, shares: [8, 7] });
  assert.deepEqual(rows.map((r) => r.part_qty), [8, 7]);
  assert.deepEqual(diffParts([], [{ date: TUE, start: 600, end: 700 }, { date: WED, start: 510, end: 600 }], {}, { shares: null }).rows.map((r) => r.part_qty), [null, null]);
});

const models = [
  { id: 'simplex', name: 'Simplex', short_code: 'Simplex', active: true, test_area_id: 'qc' },
  { id: 'air', name: 'MediAir', short_code: 'MediAir', active: true, test_area_id: 'qc' },
];
const qt = { id: 'qt', name: 'Quality testing', requires_pump: true, is_testing: true, counts_as_output: true };
const cfg = capacityConfig({
  areas: [{ id: 'qc', name: 'Quality Check', max_pumps: 7, capacity_mode: 'simultaneous', active: true }],
  limits: [{ id: 'L1', test_area_id: 'qc', name: 'MediAir + Simplex', max_pumps: 6, active: true }],
  limitModels: [{ test_limit_id: 'L1', pump_model_id: 'simplex' }, { test_limit_id: 'L1', pump_model_id: 'air' }],
  sharedTasks: [], models, tasks: [qt], equipment: [],
});
const part = (o) => ({ person_id: 'p', task_id: 'qt', pump_model_id: 'simplex', any_pump: false, qty_target: 15, ...o });
const series = (mode) => [
  part({ id: 'h', work_date: TUE, start_time: '13:30', end_time: '16:30', part_of: null, part_qty: mode === 'spread' ? 4 : null }),
  part({ id: 'p2', work_date: WED, start_time: '13:00', end_time: '16:30', part_of: 'h', part_qty: mode === 'spread' ? 5 : null }),
  part({ id: 'p3', work_date: THU, start_time: '13:00', end_time: '16:30', part_of: 'h', part_qty: mode === 'spread' ? 6 : null }),
];

test('capacity uses each part\'s share (no 15/7 on every day)', () => {
  const rows = series('spread');
  for (const [iso, n] of [[TUE, 4], [WED, 5], [THU, 6]]) {
    const c = capacityForDay(rows, cfg, iso);
    assert.equal(c.areas[0].peak, n, `${iso}: Quality Check ${n}/7`);
    assert.equal(c.limits[0].peak, n);
    assert.equal(c.jobMsgs.size, 0, 'nothing over a limit');
  }
});

test('"All at once" counts the full quantity in every part', () => {
  const rows = series('all');
  for (const iso of [TUE, WED, THU]) {
    const c = capacityForDay(rows, cfg, iso);
    assert.equal(c.areas[0].peak, 15);
    const flags = [...c.jobFlags.values()].flat();
    assert.ok(flags.some((f) => f.name === 'Quality Check' && f.n === 15 && f.max === 7));
    assert.ok(flags.some((f) => f.name === 'MediAir + Simplex' && f.n === 15 && f.max === 6));
  }
});

test('weekly summary and the export count each part\'s share once, in its own week; units done once', () => {
  const rows = [...series('spread'), part({ id: 'p4', work_date: MON, start_time: '08:30', end_time: '09:00', part_of: 'h', part_qty: 0 })];
  rows[0].qty_done = 3;
  const sum = computeSummary({ monday: new Date(2026, 11, 7), assignments: rows, notes: [], tasks: [qt], models, types: [], allTasks: false });
  assert.equal(sum.grand.planned, 15, '4 + 5 + 6 this week');
  assert.ok(rows.every(countsQty));
  // "all at once": counted once, on part 1
  const all = computeSummary({ monday: new Date(2026, 11, 7), assignments: series('all'), notes: [], tasks: [qt], models, types: [], allTasks: false });
  assert.equal(all.grand.planned, 15);
  // mixed pumps scale to the part's share
  const mixed = counted({ id: 'm', qty_target: 10, any_pump: true, pump_mix: [{ pump_model_id: 'simplex', qty: 6 }, { pump_model_id: 'air', qty: 4 }], part_qty: 5 });
  assert.equal(mixed.qty_target, 5);
  assert.equal(mixed.pump_mix.reduce((t, x) => t + x.qty, 0), 5);
});

test('a share over a limit: room per part, "Reduce quantity per day" moves the rest to parts with room', () => {
  assert.equal(maxFitting(15, (q) => q <= 6), 6);
  assert.equal(maxFitting(15, () => false), 0);
  assert.deepEqual(capShares([4, 8, 3], [6, 6, 6]), { shares: [6, 6, 3], left: 0 });
  assert.deepEqual(capShares([9, 9], [6, 6]), { shares: [6, 6], left: 6 });
});

// ------------------------------------------------------------------ warnings
test('grouped warnings: one line per type, most important first', () => {
  const g = groupWarnings([
    { kind: 'untrained', text: 'Amira is not trained on Simplex.' },
    { kind: 'capacity', date: TUE, name: 'Quality Check', n: 15, max: 7, at: '13:30' },
    { kind: 'capacity', date: TUE, name: 'MediAir + Simplex', n: 15, max: 6, at: '13:30' },
    { kind: 'capacity', date: WED, name: 'Quality Check', n: 15, max: 7, at: '08:30' },
    { kind: 'capacity', date: THU, name: 'Quality Check', n: 15, max: 7, at: '08:30' },
    { kind: 'overlap', date: WED, name: 'Repair', at: '09:00' },
    { kind: 'overlap', date: WED, name: 'Assessment', at: '10:45' },
    { kind: 'overlap', date: WED, name: 'Repair', at: '09:00' },
    { kind: 'hours', text: 'Outside Amira’s hours (08:30 to 16:30).' },
  ]);
  assert.deepEqual(g.map((x) => x.kind), ['overlap', 'hours', 'capacity', 'untrained']);
  assert.equal(g[0].text, 'Overlaps 2 jobs on Wed: Repair 09:00, Assessment 10:45');
  assert.equal(g[2].text, 'Test capacity over the limit on Tue 8, Wed 9, Thu 10 Dec (Quality Check 15/7, MediAir + Simplex 15/6)');
  assert.equal(g[2].details.length, 4, 'expandable: one line per day and limit');
  assert.equal(dayList(['2026-11-30', '2026-12-01']), 'Mon 30 Nov, Tue 1 Dec');
  const two = groupWarnings([{ kind: 'overlap', date: WED, name: 'Repair', at: '09:00' }, { kind: 'overlap', date: THU, name: 'Repair', at: '09:00' }]);
  assert.equal(two[0].text, 'Overlaps 2 jobs on Wed, Thu: Wed Repair 09:00; Thu Repair 09:00');
  for (const x of g) assert.ok(!/[—–]/.test(x.text), 'no em or en dashes');
});

test('"Start at next free time": the next free slot, past other work and breaks', () => {
  const di = days({ busy: REPAIR_ASSESS });
  // a re-flowing job only needs a free moment: Wed 09:00 is Repair → 10:30, which is the break → 10:45 is Assessment → 13:00
  assert.deepEqual(nextFreeStart({ date: WED, start: H('09:00'), dayInfo: di }), { date: WED, start: H('13:00') });
  // a one-day job of 4h needs a free stretch that long: Wed 13:00–16:30 is 3h30 → Thu has the same → Fri 08:30
  assert.deepEqual(nextFreeStart({ date: WED, start: H('09:00'), work: 240, dayInfo: di, whole: true }), { date: FRI, start: H('08:30') });
  // a free start stays where it is
  assert.deepEqual(nextFreeStart({ date: TUE, start: H('13:30'), dayInfo: di }), { date: TUE, start: H('13:30') });
  // the day is full: the next working day (weekend skipped)
  const full = days({ busy: { [FRI]: [['08:30', '16:30']] } });
  assert.deepEqual(nextFreeStart({ date: FRI, start: H('09:00'), dayInfo: full }), { date: MON, start: H('08:30') });
});

test('"Split into more parts": no part longer than the cap; parts still never overlap', () => {
  const di = days();
  const parts = planSeries({ date: TUE, start: H('08:30'), total: 360, dayInfo: di, maxPart: 120 });
  assert.ok(parts.every((p) => p.work <= 120));
  assert.equal(parts.reduce((t, p) => t + p.work, 0), 360);
  assert.deepEqual(checkParts(parts, { dayInfo: di, total: 360 }), []);
  // spread over the parts, each part has fewer pumps at once
  const shares = sharesFor(parts, { total: 15 });
  assert.ok(Math.max(...shares) <= 5);
});
