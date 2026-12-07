// Continued parts fit around existing work. Run: npm run test:unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSeries, editJob, adjustPart, diffParts, partsOf, checkParts, lockedClashes, busyIntervals, freeGaps, sumWork, fmt, partsText } from '../../src/series.js';
import { placeOn } from '../../src/daytime.js';

// Mon–Fri 08:30–16:30, break 10:30–10:45, lunch 12:30–13:00 (2026-11-24 is a Tuesday)
const H = (m) => { const [a, b] = m.split(':').map(Number); return a * 60 + b; };
const STD = { ws: H('08:30'), we: H('16:30'), breaks: [{ s: H('10:30'), e: H('10:45') }, { s: H('12:30'), e: H('13:00') }] };
const weekday = (iso) => { const d = new Date(`${iso}T12:00:00`).getDay(); return d !== 0 && d !== 6; };
/** dayInfo with other jobs on some days: busy = { iso: [['08:30', '10:30'], …] } */
const days = ({ busy = {}, off = [] } = {}) => (iso) => {
  if (!weekday(iso) || off.includes(iso)) return null;
  return { ...STD, busy: (busy[iso] || []).map(([a, b]) => [H(a), H(b)]) };
};
const show = (parts) => parts.map((p) => `${p.date} ${fmt(p.start)}-${fmt(p.end)}`);
const TUE = '2026-11-24', WED = '2026-11-25', THU = '2026-11-26', FRI = '2026-11-27';
function sound(parts, dayInfo, total) { assert.deepEqual(checkParts(parts, { dayInfo, total }), [], show(parts).join(', ')); }

test('next day partly booked: the continued part starts at the next free time, not at 08:30', () => {
  const di = days({ busy: { [WED]: [['08:30', '10:30']] } });
  const parts = planSeries({ date: TUE, start: H('15:00'), total: 180, dayInfo: di });
  // Wed is free from 10:30, but 10:30–10:45 is the break → 10:45 + 1h30 = 12:15
  assert.deepEqual(show(parts), [`${TUE} 15:00-16:30`, `${WED} 10:45-12:15`]);
  sound(parts, di, 180);
});

test('fill gaps: a day\'s part is split around another job (the notice example)', () => {
  const di = days({ busy: { [WED]: [['08:30', '10:30'], ['13:00', '14:00']] } });
  const parts = planSeries({ date: TUE, start: H('15:00'), total: 240, dayInfo: di });
  assert.deepEqual(show(parts), [`${TUE} 15:00-16:30`, `${WED} 10:45-12:30`, `${WED} 14:00-14:45`]);
  assert.equal(partsText(parts, (iso) => ({ [TUE]: 'Tue', [WED]: 'Wed' })[iso]), 'Tue 15:00 to 16:30 → Wed 10:45 to 12:30 → Wed 14:00 to 14:45');
  sound(parts, di, 240);
});

test('one block per day: the first free gap only, the rest the next day', () => {
  const di = days({ busy: { [WED]: [['08:30', '10:30'], ['13:00', '14:00']] } });
  const parts = planSeries({ date: TUE, start: H('15:00'), total: 240, dayInfo: di, fill: 'block' });
  assert.deepEqual(show(parts), [`${TUE} 15:00-16:30`, `${WED} 10:45-12:30`, `${THU} 08:30-09:15`]);
  assert.equal(new Set(parts.map((p) => p.date)).size, parts.length, 'never two parts on one day');
  sound(parts, di, 240);
});

test('next day fully booked: moves on to the next working day', () => {
  const di = days({ busy: { [WED]: [['08:30', '16:30']] } });
  const parts = planSeries({ date: TUE, start: H('15:00'), total: 180, dayInfo: di });
  assert.deepEqual(show(parts), [`${TUE} 15:00-16:30`, `${THU} 08:30-10:00`]);
  sound(parts, di, 180);
});

test('a gap smaller than the work left: it is used, the rest goes on', () => {
  // Wed: only 09:00–09:30 is free before a long job
  const di = days({ busy: { [WED]: [['08:30', '09:00'], ['09:30', '16:30']] } });
  const parts = planSeries({ date: TUE, start: H('15:00'), total: 180, dayInfo: di });
  assert.deepEqual(show(parts), [`${TUE} 15:00-16:30`, `${WED} 09:00-09:30`, `${THU} 08:30-09:30`]);
  sound(parts, di, 180);
});

test('absence (or day off) on the next day: skipped', () => {
  const di = days({ off: [WED] });
  const parts = planSeries({ date: TUE, start: H('15:00'), total: 180, dayInfo: di });
  assert.deepEqual(show(parts), [`${TUE} 15:00-16:30`, `${THU} 08:30-10:00`]);
});

test('a job added later that overlaps a continued part: re-flow moves the part, same rows, no overlap', () => {
  const before = planSeries({ date: TUE, start: H('15:00'), total: 180, dayInfo: days() });
  assert.deepEqual(show(before), [`${TUE} 15:00-16:30`, `${WED} 08:30-10:00`]);
  const rows = before.map((p, i) => ({ id: `r${i}`, part_of: i ? 'r0' : null, work_date: p.date, start_time: fmt(p.start), end_time: fmt(p.end), work_minutes: i ? null : 180 }));
  // someone books Wed 09:00–11:00 for this person
  const di = days({ busy: { [WED]: [['09:00', '11:00']] } });
  const after = editJob({ current: partsOf(rows), date: TUE, start: H('15:00'), total: 180, dayInfo: di });
  assert.deepEqual(show(after), [`${TUE} 15:00-16:30`, `${WED} 08:30-09:00`, `${WED} 11:00-12:00`]);
  sound(after, di, 180);
  const d = diffParts(rows, after, {}, { total: 180 });
  assert.deepEqual(d.rows.slice(0, 2).map((r) => r.id), ['r0', 'r1'], 'existing rows re-used');
  assert.equal(d.rows.filter((r) => !r.id).length, 1, 'only the extra piece is added');
  // in "one block per day" the Wed part moves after the new job instead
  const block = editJob({ current: partsOf(rows), date: TUE, start: H('15:00'), total: 180, dayInfo: di, fill: 'block' });
  assert.deepEqual(show(block), [`${TUE} 15:00-16:30`, `${WED} 08:30-09:00`, `${THU} 08:30-09:30`]);
});

test('locked part: stays where it is; a job overlapping it is reported, never moved over', () => {
  const cur = planSeries({ date: TUE, start: H('09:00'), total: 15 * 60, dayInfo: days() });
  const { parts: adj } = adjustPart({ current: cur, index: 1, start: H('13:00'), end: H('15:00'), mode: 'reflow', total: 900, dayInfo: days() });
  assert.ok(show(adj).includes(`${WED} 13:00-15:00`) && adj.find((p) => p.date === WED && p.start === H('13:00')).locked);
  // a meeting is booked over the locked part, and another job on Thu morning
  const di = days({ busy: { [WED]: [['14:00', '15:00']], [THU]: [['08:30', '10:30']] } });
  const again = editJob({ current: adj, date: TUE, start: H('09:00'), total: 900, dayInfo: di });
  assert.ok(show(again).includes(`${WED} 13:00-15:00`), 'the locked part is not moved');
  assert.deepEqual(lockedClashes(again, di).map((p) => `${p.date} ${fmt(p.start)}`), [`${WED} 13:00`], 'and is reported');
  assert.ok(!again.some((p) => p.date === THU && p.start < H('10:30') && !p.locked), 'unlocked parts avoid the Thu job');
  assert.equal(sumWork(again, di), 900);
});

test('background (⏱) job on the next day: ignored — it doesn\'t block the free time', () => {
  const jobs = [
    { id: 'bg', start_time: '08:00', end_time: '12:00', work_date: WED, background: true },
    { id: 'att', start_time: '13:00', end_time: '14:00', work_date: WED },
    { id: 'office', start_time: '14:00', end_time: '14:30', work_date: WED },
    { id: 'untimed', start_time: null, end_time: null, work_date: WED },
    { id: 'me', start_time: '08:30', end_time: '10:00', work_date: WED },   // the job's own part
  ];
  const busy = busyIntervals(jobs, WED, { isBg: (j) => j.background, place: placeOn, exclude: new Set(['me']) });
  assert.deepEqual(busy, [[H('13:00'), H('14:00')], [H('14:00'), H('14:30')]]);
  const di = (iso) => (iso === WED ? { ...STD, busy } : days()(iso));
  const parts = planSeries({ date: TUE, start: H('15:00'), total: 180, dayInfo: di });
  assert.deepEqual(show(parts), [`${TUE} 15:00-16:30`, `${WED} 08:30-10:00`], 'starts at 08:30 despite the background job');
});

test('the first part keeps the start you chose; free gaps helper', () => {
  const di = days({ busy: { [TUE]: [['14:30', '15:30']] } });
  const parts = planSeries({ date: TUE, start: H('15:00'), total: 180, dayInfo: di });
  assert.equal(show(parts)[0], `${TUE} 15:00-16:30`);
  assert.deepEqual(freeGaps(H('08:30'), H('16:30'), [[H('09:00'), H('10:00')], [H('09:30'), H('11:00')]]), [[H('08:30'), H('09:00')], [H('11:00'), H('16:30')]]);
});

test('sweep: never overlapping parts or other work, never more parts than needed', () => {
  const busyDays = [{}, { [WED]: [['08:30', '10:30']] }, { [WED]: [['08:30', '16:30']], [THU]: [['10:00', '11:00'], ['13:00', '15:00']] },
    { [TUE]: [['15:30', '16:00']], [WED]: [['09:00', '09:20'], ['12:00', '14:00']] }];
  for (const busy of busyDays) for (const fill of ['gaps', 'block']) for (const total of [30, 120, 400, 1200]) for (const start of [H('08:30'), H('15:00'), H('16:10')]) {
    const di = days({ busy, off: [FRI] });
    const parts = planSeries({ date: TUE, start, total, dayInfo: di, fill });
    assert.deepEqual(checkParts(parts, { dayInfo: di, total }), [], `${fill} ${fmt(start)} ${total}: ${show(parts)}`);
    assert.equal(sumWork(parts, di), total);
    if (fill === 'block') assert.equal(new Set(parts.map((p) => p.date)).size, parts.length);
  }
});
