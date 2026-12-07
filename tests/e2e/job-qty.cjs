const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path');
const mock = require('./mockdb.cjs');
// Multi-day jobs: quantity, capacity, overlaps and grouped warnings.
// The reported case: Simplex Quality Testing ×15 from Tue 13:30 to Thu 17:00, with a recurring
// Repair 09:00 to 10:30 and Assessment 10:45 to 13:00 on Wed and Thu. It must become parts that fill
// the free gaps (no overlaps), each part with its share of the 15 pumps, and the capacity row must use
// the shares. Also: "Quantity is: All at once", editing a share by hand, grouped warnings,
// "Start at next free time", "Convert to parts" (with Undo) on an old one-block job, background jobs.
// Run:  npm run test:qty   (needs Playwright + Chromium): in-memory mock of Supabase (mockdb.cjs).
const root = process.argv[2] || 'dist-test', out = process.argv[3] || require('os').tmpdir();
const srv = http.createServer((q, r) => { let p = path.join(root, decodeURIComponent(q.url.split('?')[0])); if (p.endsWith('/')) p += 'index.html';
  fs.readFile(p, (e, d) => { if (e) { r.writeHead(404); return r.end(); } const ext = path.extname(p); r.writeHead(200, { 'content-type': { '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.woff2': 'font/woff2' }[ext] || 'text/html' }); r.end(d); }); }).listen(5203);
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const add = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const now = new Date(); const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
const mon = add(today, 7 - ((today.getDay() + 6) % 7));          // next Monday: always in the future
const D = (i) => iso(add(mon, i));
const WEEK = D(0), WEEK2 = D(7);
const db = mock.seed();
const M = (n) => db.pump_models.find((m) => m.name === n).id, K = (n) => db.tasks.find((t) => t.name === n).id, B = (n) => db.build_types.find((t) => t.name === n).id;
db.tasks.push({ id: 'tAssess', name: 'Assessment', requires_pump: false, counts_as_output: false, is_background: false, is_testing: false, allows_any_pump: false, active: true, sort_order: 37, category: 'production' });
db.people.push({ id: 'pS', name: 'Sam Lee', job_title: 'Test technician', active: true }, { id: 'pL', name: 'Lena Ortiz', job_title: 'Test technician', active: true });
for (const p of ['pS', 'pL']) for (const m of ['Simplex', 'QPro 2000']) db.person_skills.push({ person_id: p, pump_model_id: M(m) });
// recurring Repair 09:00 to 10:30 and Assessment 10:45 to 13:00, every Wed and Thu
const R = (id, task, s, e, o = {}) => db.recurring_jobs.push({ id, person_id: 'pS', task_id: K(task), pump_model_id: null, any_pump: false, pump_mix: null, build_type_id: null, qty_target: null,
  notes: null, start_time: s, end_time: e, background: null, equipment_id: null, pattern: 'weekly', weekdays: [3, 4], interval_weeks: 1, start_date: iso(today), end_date: null, active: true, ...o });
R('recRep', 'Repair', '09:00:00', '10:30:00', { pump_model_id: M('Simplex'), build_type_id: B('Production'), qty_target: 1 });
R('recAss', 'Assessment', '10:45:00', '13:00:00');
mock.generate(db);
// Lena (the week after): an old "Ends on" attended job saved as ONE block (before 016), on top of her Wednesday job
const base = { pump_mix: null, any_pump: false, background: null, equipment_id: null, recurring_id: null, recurring_date: null, recurring_detached: false, pause_for_breaks: true,
  part_of: null, part_locked: false, work_minutes: null, part_qty: null, qty_mode: null, notes: null, created_at: '2026-11-20T09:00:00Z' };
db.assignments.push({ ...base, id: 'legacy1', person_id: 'pL', work_date: D(8), end_date: D(10), start_time: '13:30:00', end_time: '17:00:00', task_id: K('Quality testing'),
  pump_model_id: M('Simplex'), build_type_id: B('Production'), qty_target: 6 });
db.assignments.push({ ...base, id: 'lWed', person_id: 'pL', work_date: D(9), end_date: null, start_time: '09:00:00', end_time: '10:30:00', task_id: K('Final assembly'),
  pump_model_id: M('QPro 2000'), build_type_id: B('Production'), qty_target: 2 });

let fails = 0; const ok = (c, msg) => { if (!c) fails++; console.log((c ? 'PASS ' : 'FAIL ') + msg); };
const BASE = 'http://localhost:5203/';
async function login(vp) {
  const b = await chromium.launch(); const ctx = await b.newContext({ viewport: vp, timezoneId: 'Europe/London' }); const pg = await ctx.newPage();
  const errs = []; pg.on('pageerror', (e) => errs.push(e.message));
  await pg.route('https://example.supabase.co/**', mock('admin', db)); await mock.mockRealtime(pg);
  await pg.goto(BASE); await pg.fill('#email', 'p@x.com'); await pg.fill('#password', 'x'); await pg.click('button[type=submit]');
  await pg.waitForSelector('#main[data-loaded="1"]'); return { b, pg, errs };
}
const dlg = (pg) => pg.locator('dialog').last();
const settle = (pg, ms = 400) => pg.waitForTimeout(ms);
async function sel(loc, text) { const v = await loc.locator('option', { hasText: text }).first().getAttribute('value'); await loc.selectOption(v); }
const cellOf = (pg, id, isoS) => pg.locator(`.planner tbody tr[data-person="${id}"] td.day-cell[data-day="${isoS}"]`);
const summary = async (pg) => (await dlg(pg).locator('.timing-summary').innerText()).replace(/\s+/g, ' ');
const lastToast = async (pg) => (await pg.locator('.toast').last().textContent()).replace(/\s+/g, ' ');
const toastAction = (pg, name) => pg.locator('.toast').last().getByRole('button', { name });
async function week(pg, w = WEEK) { await pg.goto(BASE + `#/planner?week=${w}`); await pg.waitForSelector('.planner'); await settle(pg, 400); }
let confirms = [];   // "Save anyway?" texts seen
async function save(pg) {
  await dlg(pg).locator('.modal-actions .btn-primary').click(); await settle(pg, 700);
  const c = pg.locator('dialog[open]').filter({ hasText: 'Save anyway?' });
  if (await c.count()) { confirms.push((await c.last().innerText()).replace(/\s+/g, ' ')); await c.last().getByRole('button', { name: 'Save anyway' }).click(); await settle(pg, 900); }
}
const min = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const jobOf = (headId) => db.assignments.filter((a) => a.id === headId || a.part_of === headId)
  .sort((a, b) => (a.part_of ? 1 : 0) - (b.part_of ? 1 : 0) || (a.work_date + a.start_time < b.work_date + b.start_time ? -1 : 1));
const txt = (rows) => rows.map((a) => `${a.work_date.slice(5)} ${a.start_time.slice(0, 5)}-${a.end_time.slice(0, 5)}${a.part_qty != null ? ' ×' + a.part_qty : ''}`).join(' · ');
/** Attended rows of a person that overlap each other on the same day (background jobs don't count). */
function overlaps(pid) {
  const rows = db.assignments.filter((a) => a.person_id === pid && a.start_time && !a.background);
  const out = [];
  for (const [i, a] of rows.entries()) for (const o of rows.slice(i + 1)) {
    if (a.work_date !== o.work_date) continue;
    const aE = a.end_date && a.end_date > a.work_date ? 24 * 60 : min(a.end_time), oE = o.end_date && o.end_date > o.work_date ? 24 * 60 : min(o.end_time);
    if (min(a.start_time) < oE && min(o.start_time) < aE) out.push(`${a.work_date} ${a.start_time.slice(0, 5)} / ${o.start_time.slice(0, 5)}`);
  }
  // a block running over several days also sits on the following days
  for (const a of rows.filter((x) => x.end_date && x.end_date > x.work_date)) for (const o of rows) {
    if (o === a || o.work_date <= a.work_date || o.work_date > a.end_date) continue;
    if (o.work_date < a.end_date || min(o.start_time) < min(a.end_time)) out.push(`${o.work_date} block / ${o.start_time.slice(0, 5)}`);
  }
  return out;
}
/** Peak on the "Quality Check" capacity pill for a day ("Quality Check 3/7" → 3). */
async function capPeak(pg, isoS) {
  const idx = [0, 1, 2, 3, 4, 5, 6].find((i) => D(i) === isoS || D(i + 7) === isoS);
  const t = await pg.locator('.planner tbody tr.cap-row td.day-cell').nth(idx).innerText();
  const m = t.replace(/\s+/g, ' ').match(/Quality Check (\d+)\/7/);
  return m ? Number(m[1]) : 0;
}
const shareVals = async (pg) => Promise.all((await dlg(pg).locator('.share-inp').all()).map(async (e) => Number(await e.inputValue())));

(async () => {
  let { b, pg, errs } = await login({ width: 1440, height: 1000 });
  ok(db.assignments.filter((a) => a.person_id === 'pS' && a.recurring_id && (a.work_date === D(2) || a.work_date === D(3))).length === 4, 'Sam has the recurring Repair and Assessment on Wed and Thu');
  await week(pg);

  // ---- 1. The reported case: attended "Runs over several days" job becomes parts in the free gaps
  await cellOf(pg, 'pS', D(1)).getByText('+ Add').click(); await settle(pg, 200);
  await sel(dlg(pg).getByLabel('Task / operation'), 'Quality testing'); await settle(pg, 100);
  await sel(dlg(pg).getByLabel('Pump model'), 'Simplex');
  await dlg(pg).getByLabel('Quantity target').fill('15');
  await dlg(pg).getByLabel('Start time').fill('13:30');
  await dlg(pg).getByLabel('Runs over several days').check(); await settle(pg, 150);
  await dlg(pg).getByLabel('Ends on').fill(D(3));
  await dlg(pg).getByLabel('End time').fill('17:00'); await settle(pg, 800);
  let sm = await summary(pg);
  ok(/fitted around other work ✓/.test(sm) && /Where the parts will land/.test(sm + await dlg(pg).innerText()), 'preview before saving: "… parts over N working days, fitted around other work ✓" and "Where the parts will land": ' + sm.slice(0, 220));
  ok(/Part 1 · Tue \d+ \w+ 13:30 to 16:30/.test(sm) && /Part 2 · Wed \d+ \w+ 08:30 to 09:00/.test(sm) && /Part 3 · Wed \d+ \w+ 13:00 to 16:30/.test(sm), 'parts fill the gaps around Repair and Assessment (Tue 13:30 to 16:30, Wed 08:30 to 09:00, Wed 13:00 to 16:30)');
  ok(!/[—–]/.test(sm), 'no em or en dashes in the summary');
  ok(await dlg(pg).locator('.warn-box[data-kind="capacity"]').count() === 0, 'spread: each part’s share is within the limits, no capacity warning');
  ok(await dlg(pg).getByLabel('Quantity is').isVisible() && await dlg(pg).getByLabel('Quantity is').inputValue() === 'spread', '"Quantity is" shown, "Spread across the parts" by default for an attended job');
  let shares = await shareVals(pg);
  ok(shares.length > 1 && shares.reduce((s, x) => s + x, 0) === 15 && shares.every((x) => Number.isInteger(x) && x >= 0), `each part shows its share, whole pumps, total 15: ${shares.join(' + ')}`);
  ok(/Part 2 · Wed .* · ×/.test(sm) && await dlg(pg).getByLabel('Part 2 share of the quantity').inputValue() === String(shares[1]), 'share shown per part ("Part 2 · … · ×n", editable)');
  ok(await dlg(pg).locator('.warn-box[data-kind="overlap"]').count() === 0, 'no overlap warning in the form');
  await dlg(pg).locator('.timing-summary').scrollIntoViewIfNeeded(); await settle(pg, 150);
  await dlg(pg).screenshot({ path: path.join(out, 'qty-1-preview.png') });
  await save(pg);
  const head = db.assignments.find((a) => a.person_id === 'pS' && !a.part_of && !a.recurring_id);
  let rows = jobOf(head.id);
  ok(rows.length > 2 && rows.every((a) => !a.end_date || a.end_date === a.work_date), `saved as ${rows.length} parts, none runs past its day: ${txt(rows)}`);
  ok(overlaps('pS').length === 0, 'no overlaps with Repair and Assessment: ' + overlaps('pS').join(', '));
  ok(rows.reduce((s, a) => s + (a.part_qty || 0), 0) === 15 && rows.every((a) => a.qty_target === 15) && head.qty_mode === 'spread', 'saved shares add up to 15; the job quantity stays 15 on every part; Quantity is: spread');
  ok(JSON.stringify(rows.map((a) => a.part_qty)) === JSON.stringify(shares), 'saved shares are the ones previewed');
  // capacity per day uses the shares
  await week(pg);
  const days = [...new Set(rows.map((a) => a.work_date))].filter((d) => d <= D(6));
  const capOk = [];
  for (const d of days) {
    const want = Math.max(...rows.filter((a) => a.work_date === d).map((a) => a.part_qty));
    capOk.push([d, want, await capPeak(pg, d)]);
  }
  ok(capOk.every(([, w, g]) => w === g) && capOk.every(([, w]) => w < 15), 'capacity per day = the part’s share, not 15: ' + capOk.map(([d, w, g]) => `${d.slice(5)} ${g}/7 (share ${w})`).join(', '));
  const chip = cellOf(pg, 'pS', D(1)).locator('.chip', { hasText: 'Simplex' }).first();
  ok(new RegExp(`× ?${rows[0].part_qty}\\b`).test(await chip.textContent()), 'the Tue chip shows its share: ' + (await chip.textContent()).replace(/\s+/g, ' ').slice(0, 80));
  ok(/of 15 \(this part\)/.test(await chip.getAttribute('title') || '') || /of 15/.test(await chip.locator('.part-tag').first().getAttribute('title').catch(() => '') || ''), 'tooltip: "n of 15 (this part)"');
  await pg.screenshot({ path: path.join(out, 'qty-2-planner.png') });

  // ---- 2. Edit a share by hand: the others adjust, the total stays 15
  await chip.click(); await settle(pg, 800);
  const inp = dlg(pg).locator('.share-inp').first();
  await inp.fill('5'); await inp.dispatchEvent('change'); await settle(pg, 400);
  shares = await shareVals(pg);
  ok(shares[0] === 5 && shares.reduce((s, x) => s + x, 0) === 15, 'part 1 set to 5 by hand: the others adjust, total 15: ' + shares.join(' + '));
  await save(pg);
  rows = jobOf(head.id);
  ok(rows[0].part_qty === 5 && rows.reduce((s, a) => s + (a.part_qty || 0), 0) === 15, 'saved: part 1 ×5, total 15: ' + txt(rows));

  // ---- 3. "All at once": every part counts the full 15 → grouped capacity warning
  await week(pg);
  await cellOf(pg, 'pS', D(1)).locator('.chip', { hasText: 'Simplex' }).first().click(); await settle(pg, 800);
  await dlg(pg).getByLabel('Quantity is').selectOption('all'); await settle(pg, 600);
  const capBox = dlg(pg).locator('.warn-box[data-kind="capacity"]');
  ok(await capBox.count() === 1, 'capacity warnings grouped into ONE line');
  const capText = (await capBox.innerText()).replace(/\s+/g, ' ');
  ok(/Test capacity over the limit on Tue \d+, Wed \d+, Thu \d+(, Fri \d+)? \w+/.test(capText) && /Quality Check 15\/7/.test(capText) && /MediAir \+ Simplex 15\/6/.test(capText), 'grouped: "Test capacity over the limit on Tue, Wed, Thu (Quality Check 15/7, MediAir + Simplex 15/6)": ' + capText.slice(0, 200));
  ok(await capBox.getByRole('button', { name: 'Reduce quantity per day' }).count() === 0 && await capBox.getByRole('button', { name: 'Split into more parts' }).count() === 1, 'All at once: "Split into more parts" offered (switches to Spread), no "Reduce quantity per day"');
  ok(await dlg(pg).locator('.share-inp').count() === 0, 'All at once: no per-part shares');
  await capBox.scrollIntoViewIfNeeded(); await settle(pg, 150);
  await dlg(pg).screenshot({ path: path.join(out, 'qty-3-all-at-once.png') });
  await save(pg);
  rows = jobOf(head.id);
  ok(rows.every((a) => a.part_qty == null) && rows[0].qty_mode === 'all', 'saved "All at once": no shares, mode all');
  await week(pg);
  ok(await capPeak(pg, D(2)) === 15, '"All at once" counts the full 15 on Wednesday');
  // back to spread, then a quantity too big for one part → Split into more parts / Reduce quantity per day
  await cellOf(pg, 'pS', D(1)).locator('.chip', { hasText: 'Simplex' }).first().click(); await settle(pg, 800);
  await dlg(pg).getByLabel('Quantity is').selectOption('spread'); await settle(pg, 300);
  await dlg(pg).getByLabel('Quantity target').fill('60'); await dlg(pg).getByLabel('Quantity target').press('Tab'); await settle(pg, 700);
  const cap2 = dlg(pg).locator('.warn-box[data-kind="capacity"]');
  ok(await cap2.count() === 1 && await cap2.getByRole('button', { name: 'Split into more parts' }).count() === 1 && await cap2.getByRole('button', { name: 'Reduce quantity per day' }).count() === 1,
    'one part’s share over the limit: "Split into more parts" and "Reduce quantity per day" offered');
  const before = await dlg(pg).locator('.share-inp').count();
  await cap2.getByRole('button', { name: 'Split into more parts' }).click(); await settle(pg, 700);
  const after = await shareVals(pg);
  ok(after.length > before && after.reduce((s, x) => s + x, 0) === 60, `"Split into more parts": ${before} → ${after.length} parts, total still 60`);
  await dlg(pg).getByRole('button', { name: 'Cancel' }).click(); await settle(pg, 300);
  // restore: spread, ×15
  await cellOf(pg, 'pS', D(1)).locator('.chip', { hasText: 'Simplex' }).first().click(); await settle(pg, 800);
  await dlg(pg).getByLabel('Quantity is').selectOption('spread'); await settle(pg, 400); await save(pg);
  rows = jobOf(head.id);
  ok(rows.reduce((s, a) => s + (a.part_qty || 0), 0) === 15 && overlaps('pS').length === 0, 'back to spread: shares add up to 15, still no overlaps');

  // ---- 4. Grouped overlap warning + "Start at next free time" (the week after)
  await week(pg, WEEK2);
  await cellOf(pg, 'pS', D(9)).getByText('+ Add').click(); await settle(pg, 200);
  await sel(dlg(pg).getByLabel('Task / operation'), 'Final assembly'); await settle(pg, 100);
  await sel(dlg(pg).getByLabel('Pump model'), 'QPro 2000'); await dlg(pg).getByLabel('Quantity target').fill('2');
  await dlg(pg).getByLabel('Start time').fill('09:00');
  if (await dlg(pg).getByLabel('Work time').isHidden()) await dlg(pg).getByRole('button', { name: 'Work time' }).click();
  await dlg(pg).getByLabel('Work time').fill('3h'); await settle(pg, 800);
  const ov = dlg(pg).locator('.warn-box[data-kind="overlap"]');
  const ovText = (await ov.first().innerText().catch(() => '')).replace(/\s+/g, ' ');
  ok(await ov.count() === 1 && /Overlaps 2 jobs on Wed: Repair 09:00, Assessment 10:45/.test(ovText), 'one overlap line: "Overlaps 2 jobs on Wed: Repair 09:00, Assessment 10:45": ' + ovText);
  const boxes = await dlg(pg).locator('.warn-box, .note-box').evaluateAll((els) => els.map((e) => e.dataset.kind));
  ok(boxes[0] === 'overlap', 'overlaps listed first: ' + boxes.join(', '));
  await ov.first().scrollIntoViewIfNeeded(); await settle(pg, 150);
  await dlg(pg).screenshot({ path: path.join(out, 'qty-4-overlap.png') });
  await ov.getByRole('button', { name: 'Start at next free time' }).click(); await settle(pg, 800);
  sm = await summary(pg);
  ok(await dlg(pg).locator('.warn-box[data-kind="overlap"]').count() === 0, '"Start at next free time": no overlap any more: ' + sm.slice(0, 160));
  ok(await dlg(pg).getByLabel('Start time').inputValue() === '13:00', 'part 1 moved to the next free slot (Wed 13:00, after the Assessment): ' + await dlg(pg).getByLabel('Start time').inputValue());
  await save(pg);
  ok(overlaps('pS').length === 0, 'saved: still no overlaps for Sam');

  // ---- 5. Old one-block job: report case → "Convert to parts" (with Undo)
  await week(pg, WEEK2);
  await cellOf(pg, 'pL', D(8)).locator('.chip').first().click(); await settle(pg, 800);
  sm = await summary(pg);
  ok(/Runs as one block/.test(sm) && /Where the parts will land after “Convert to parts”/.test(await dlg(pg).innerText()), 'old job: "Runs as one block … on top of Lena’s other work" and the preview of the parts');
  await dlg(pg).locator('.timing-summary').scrollIntoViewIfNeeded(); await settle(pg, 150);
  await dlg(pg).screenshot({ path: path.join(out, 'qty-5-convert.png') });
  await dlg(pg).getByRole('button', { name: 'Convert to parts' }).click(); await settle(pg, 1000);
  rows = jobOf('legacy1');
  ok(/Converted to parts\. Split into/.test(await lastToast(pg)), 'notice: ' + await lastToast(pg));
  ok(rows.length > 1 && rows.every((a) => !a.end_date) && overlaps('pL').length === 0 && rows.reduce((s, a) => s + (a.part_qty || 0), 0) === 6, 'converted: parts around Lena’s Wednesday job, shares add up to 6: ' + txt(rows));
  await toastAction(pg, 'Undo').click(); await settle(pg, 1000);
  rows = jobOf('legacy1');
  ok(rows.length === 1 && rows[0].end_date === D(10) && rows[0].end_time === '17:00:00', 'Undo: back to one block, Tue 13:30 to Thu 17:00');

  // ---- 6. Background job with an end date: stays one continuous block, "All at once"
  await week(pg);
  await cellOf(pg, 'pL', D(0)).getByText('+ Add').click(); await settle(pg, 200);
  await sel(dlg(pg).getByLabel('Task / operation'), 'Soak / burn-in test'); await settle(pg, 100);
  await sel(dlg(pg).getByLabel('Pump model'), 'QPro 2000'); await dlg(pg).getByLabel('Quantity target').fill('4');
  await dlg(pg).getByLabel('Start time').fill('14:00');
  await dlg(pg).getByLabel('Runs over several days').check(); await settle(pg, 150);
  await dlg(pg).getByLabel('Ends on').fill(D(2)); await dlg(pg).getByLabel('End time').fill('10:00'); await settle(pg, 700);
  ok(await dlg(pg).getByLabel('Quantity is').inputValue() === 'all', 'background job: "All at once" by default');
  await save(pg);
  const bg = db.assignments.filter((a) => a.person_id === 'pL' && a.work_date === D(0));
  ok(bg.length === 1 && bg[0].end_date === D(2) && !db.assignments.some((a) => a.part_of === bg[0].id), 'background job stays ONE continuous block Mon 14:00 to Wed 10:00');

  // ---- 7. No em / en dashes as dashes on the planner
  await week(pg);
  const body = await pg.locator('#main').innerText();
  ok(!/\s[—–]\s/.test(body), 'planner text has no spaced em or en dashes');
  ok(errs.length === 0, 'no page errors ' + errs.join(' | '));
  await b.close(); srv.close();
  console.log(fails ? `${fails} FAILED` : 'ALL PASSED'); process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); srv.close(); process.exit(1); });
