const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path');
const mock = require('./mockdb.cjs');
// Continued parts fit around existing work: they start at the person's next free time and fill free
// gaps (or one block per day — Settings → Planner), skip full days and absences, ignore background ⏱
// jobs; adding / moving a job re-flows the continued parts it overlaps (Undo); locked parts stay and are
// warned about; the form previews where each part lands; the notice says which mode was used.
// Run:  npm run test:gaps   (needs Playwright + Chromium) — in-memory mock of Supabase (mockdb.cjs).
const root = process.argv[2] || 'dist-test', out = process.argv[3] || require('os').tmpdir();
const srv = http.createServer((q, r) => { let p = path.join(root, decodeURIComponent(q.url.split('?')[0])); if (p.endsWith('/')) p += 'index.html';
  fs.readFile(p, (e, d) => { if (e) { r.writeHead(404); return r.end(); } const ext = path.extname(p); r.writeHead(200, { 'content-type': { '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.woff2': 'font/woff2' }[ext] || 'text/html' }); r.end(d); }); }).listen(5202);
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const add = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const now = new Date(); const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
const mon = add(today, 7 - ((today.getDay() + 6) % 7));            // next week: no "today" effects
const D = (i) => iso(add(mon, i)); const WEEK = D(0);
const day = (isoS) => { const [y, m, d] = isoS.split('-').map(Number); return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(y, m - 1, d).getDay()]; };
const db = mock.seed();
const M = (n) => db.pump_models.find((m) => m.name === n).id, K = (n) => db.tasks.find((t) => t.name === n).id, B = (n) => db.build_types.find((t) => t.name === n).id;
db.people.push({ id: 'pA', name: 'Amira Khan', active: true }, { id: 'pB', name: 'Ben Carter', active: true }, { id: 'pC', name: 'Chloe Davies', active: true }, { id: 'pD', name: 'Dan Hughes', active: true });
for (const p of ['pA', 'pB', 'pC', 'pD']) db.person_skills.push({ person_id: p, pump_model_id: M('QPro 2000') });
let n = 0;
const J = (p, d, t, s, e, o = {}) => db.assignments.push({ id: o.id || `j${++n}`, person_id: p, work_date: d, task_id: K(t), pump_model_id: o.office ? null : M('QPro 2000'), any_pump: false, pump_mix: null,
  build_type_id: o.office ? null : B('Production'), qty_target: o.office ? null : 2, notes: o.notes ?? null, background: o.bg ?? null, start_time: s, end_time: e, end_date: null,
  equipment_id: null, recurring_id: null, recurring_date: null, recurring_detached: false, part_of: null, created_at: '2026-11-20T09:00:00Z' });
// Amira's Wednesday: a job 08:30–10:30, a meeting (office) 13:00–14:00, and a background soak 08:00–12:00 (doesn't block)
J('pA', D(2), 'Final assembly', '08:30:00', '10:30:00', { id: 'aWed1' });
J('pA', D(2), 'Meetings', '13:00:00', '14:00:00', { office: true, notes: 'Weekly production meeting' });
J('pA', D(2), 'Soak / burn-in test', '08:00:00', '12:00:00', { bg: true });
// Ben's Wednesday is fully booked; a one-hour job on Monday to drag later
J('pB', D(2), 'Rework', '08:30:00', '16:30:00');
J('pB', D(0), 'Rework', '09:00:00', '10:00:00', { id: 'bMon' });
// Chloe is off on Wednesday
db.absences.push({ id: 'abC', person_id: 'pC', start_date: D(2), end_date: D(2), absence_type: 'holiday', notes: null });
// Dan: same Wednesday as Amira (for "one block per day")
J('pD', D(2), 'Final assembly', '08:30:00', '10:30:00'); J('pD', D(2), 'Meetings', '13:00:00', '14:00:00', { office: true });

let fails = 0; const ok = (c, msg) => { if (!c) fails++; console.log((c ? 'PASS ' : 'FAIL ') + msg); };
const BASE = 'http://localhost:5202/';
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
const toasts = async (pg) => (await pg.locator('.toast').allTextContents()).map((t) => t.replace(/\s+/g, ' ')).join(' ‖ ');
async function week(pg) { await pg.goto(BASE + `#/planner?week=${WEEK}`); await pg.waitForSelector('.planner'); await settle(pg, 300); }
async function saveAll(pg) { for (let i = 0; i < 4 && await pg.locator('dialog[open]').count(); i++) { await dlg(pg).locator('.modal-actions .btn-primary').click(); await settle(pg, 700); } }
async function addJob(pg, person, isoS, start, { work, end, task = 'Final assembly' }) {
  await cellOf(pg, person, isoS).getByText('+ Add').click(); await settle(pg, 200);
  await sel(dlg(pg).getByLabel('Task / operation'), task); await settle(pg, 100);
  if (await dlg(pg).getByLabel('Pump model').isVisible()) { await sel(dlg(pg).getByLabel('Pump model'), 'QPro 2000'); await dlg(pg).getByLabel('Quantity target').fill('2'); }
  await dlg(pg).getByLabel('Start time').fill(start);
  if (work) { if (await dlg(pg).getByLabel('Work time').isHidden()) await dlg(pg).getByRole('button', { name: 'Work time' }).click(); await dlg(pg).getByLabel('Work time').fill(work); }
  else await dlg(pg).getByLabel('End time').fill(end);
  await settle(pg, 900);   // the person's other jobs load in the background for the preview
}
const hm = (t) => String(t).slice(0, 5);
const series = (pid, isoS) => { const h = db.assignments.find((a) => a.person_id === pid && !a.part_of && a.work_date === isoS && db.assignments.some((x) => x.part_of === a.id)); return h ? [h, ...db.assignments.filter((x) => x.part_of === h.id)] : []; };
const txt = (rows) => rows.slice().sort((a, b) => (a.work_date + a.start_time).localeCompare(b.work_date + b.start_time)).map((r) => `${day(r.work_date)} ${hm(r.start_time)}–${hm(r.end_time)}`).join(' · ');
const toMin = (t) => { const [a, b] = String(t).split(':').map(Number); return a * 60 + b; };
/** No part of `rows` overlaps another attended / office job of that person (background jobs don't count). */
function clashFree(rows, pid) {
  const own = new Set(rows.map((r) => r.id));
  const others = db.assignments.filter((a) => a.person_id === pid && !own.has(a.id) && a.start_time && !a.background && !db.tasks.find((t) => t.id === a.task_id)?.is_background);
  return rows.every((r) => !others.some((o) => o.work_date === r.work_date && toMin(o.start_time) < toMin(r.end_time) && toMin(r.start_time) < toMin(o.end_time)));
}

(async () => {
  const { b, pg, errs } = await login({ width: 1440, height: 1000 });
  await week(pg);

  // ---- next day partly booked: parts fit around the job and the meeting (fill gaps); the background soak doesn't block
  await addJob(pg, 'pA', D(1), '15:00', { work: '4h' });
  const sm = (await dlg(pg).locator('.timing-summary').innerText()).replace(/\s+/g, ' ');
  ok(/15:00 to 16:30/.test(sm) && /10:45 to 12:30/.test(sm) && /14:00 to 14:45/.test(sm), 'form: parts fit around Wednesday\'s job and meeting — ' + sm);
  ok(await dlg(pg).locator('.mini-part-day').count() === 2 && await dlg(pg).locator(`.mini-part-day[data-day="${D(2)}"] .mini-this`).count() === 2,
    'mini timeline previews each day a part lands on (Wednesday: two parts)');
  ok(/fitted into free time/.test(await dlg(pg).locator('.mini-head').first().textContent()), 'preview says which mode is used');
  await dlg(pg).locator('.mini-box').scrollIntoViewIfNeeded(); await pg.screenshot({ path: path.join(out, 'gaps-form.png') });
  await saveAll(pg);
  const note = await toasts(pg);
  ok(/Split into 3 parts \(fitted into free time\): Tue 15:00 to 16:30 → Wed 10:45 to 12:30 → Wed 14:00 to 14:45\. Undo · Edit/.test(note), 'notice: "Split into 3 parts (fitted into free time): Tue 15:00 to 16:30 → Wed 10:45 to 12:30 → Wed 14:00 to 14:45. Undo · Edit" — ' + note);
  let rows = series('pA', D(1));
  ok(txt(rows) === 'Tue 15:00–16:30 · Wed 10:45–12:30 · Wed 14:00–14:45' && clashFree(rows, 'pA'), 'saved: 3 parts (two on Wednesday), none overlapping other work: ' + txt(rows));
  ok(rows.some((r) => r.work_date === D(2) && hm(r.start_time) === '10:45'), 'background soak (08:00–12:00) ignored: Wednesday\'s part starts 10:45, inside the soak');

  // ---- a job added later over a continued part: the part re-flows (with Undo)
  await week(pg);
  await addJob(pg, 'pA', D(2), '11:00', { end: '12:00', task: 'Rework' });
  await saveAll(pg);
  const re = await toasts(pg);
  rows = series('pA', D(1));
  ok(/Moved a continued job to fit around this: Final assembly →/.test(re), 'notice: "Moved a continued job to fit around this: …" — ' + re);
  ok(clashFree(rows, 'pA') && rows.length >= 3, 're-flowed: no part overlaps the new job — ' + txt(rows));
  await pg.locator('.toast', { hasText: 'Moved a continued job' }).getByRole('button', { name: 'Undo' }).click(); await settle(pg, 1000);
  ok(txt(series('pA', D(1))) === 'Tue 15:00–16:30 · Wed 10:45–12:30 · Wed 14:00–14:45', 'Undo puts the parts back');
  // (the new job stays; re-flow again by saving it once more)
  await week(pg);
  await cellOf(pg, 'pA', D(2)).locator('.chip', { hasText: 'Rework' }).first().click(); await dlg(pg).waitFor(); await settle(pg, 300);
  await saveAll(pg);
  rows = series('pA', D(1));
  ok(clashFree(rows, 'pA'), 're-saving the job re-flows again: ' + txt(rows));

  // ---- locked part ("Adjust this part only"): stays put; a job over it gives a warning
  await week(pg);
  await cellOf(pg, 'pA', D(1)).locator('.chip').first().click(); await settle(pg, 900);
  const last = await dlg(pg).locator('.parts-list li').count();
  await dlg(pg).locator('.parts-list li').nth(last - 1).getByRole('button', { name: 'Adjust this part only' }).click(); await settle(pg, 300);
  const lockedStart = await dlg(pg).getByLabel('Start').inputValue();
  const before = txt(series('pA', D(1)));
  await dlg(pg).locator('.modal-actions .btn-primary').click(); await settle(pg, 900);
  await pg.keyboard.press('Escape'); await settle(pg, 300);
  const locked = series('pA', D(1)).find((r) => r.part_locked);
  ok(locked && hm(locked.start_time) === lockedStart && txt(series('pA', D(1))) === before && /Part \d+ adjusted\./.test(await toasts(pg)),
    `adjusting the last of two parts on one day locks exactly that part, nothing else changes (${before})`);
  await week(pg);
  await addJob(pg, 'pA', locked.work_date, hm(locked.start_time), { end: hm(locked.end_time), task: 'Documentation' });
  await saveAll(pg);
  const w = await toasts(pg);
  ok(/the part set by hand on .* now overlaps other work: adjust it by hand/.test(w), 'warning: the locked part now overlaps — ' + w);
  ok(series('pA', D(1)).some((r) => r.id === locked.id && r.start_time === locked.start_time), 'the locked part was not moved');

  // ---- next day fully booked → the next working day; absence → skipped
  await week(pg);
  await addJob(pg, 'pB', D(1), '15:00', { work: '3h' }); await saveAll(pg);
  ok(txt(series('pB', D(1))) === 'Tue 15:00–16:30 · Thu 08:30–10:00', 'Wednesday fully booked → Thursday: ' + txt(series('pB', D(1))));
  await week(pg);
  await addJob(pg, 'pC', D(1), '15:00', { work: '3h' }); await saveAll(pg);
  ok(txt(series('pC', D(1))) === 'Tue 15:00–16:30 · Thu 08:30–10:00', 'absence on Wednesday → Thursday: ' + txt(series('pC', D(1))));

  // ---- drag a job onto a day with a continued part: the part moves out of the way
  await week(pg);
  await cellOf(pg, 'pB', D(0)).locator('.chip').first().dragTo(cellOf(pg, 'pB', D(3))); await settle(pg, 1500);
  rows = series('pB', D(1));
  ok(db.assignments.find((a) => a.id === 'bMon').work_date === D(3) && clashFree(rows, 'pB'), 'drag a job onto Thursday 09:00–10:00: Ben\'s continued part re-flows around it — ' + txt(rows));
  ok(/Moved a continued job to fit around this/.test(await toasts(pg)), 'notice after the drag');

  // ---- Settings → Planner: "Continued parts: one block per day"
  await pg.goto(BASE + '#/settings'); await pg.waitForSelector('#settings-planner'); await settle(pg, 300);
  await pg.locator('#settings-planner').getByLabel('Continued parts').selectOption('block'); await settle(pg, 500);
  ok(db.app_settings[0].continued_parts === 'block', 'Settings → Planner → "Continued parts: one block per day" saved');
  await pg.locator('#settings-planner').screenshot({ path: path.join(out, 'gaps-settings.png') });
  await week(pg);
  await addJob(pg, 'pD', D(1), '15:00', { work: '4h' }); await saveAll(pg);
  ok(/Split into 3 parts \(one block per day\): Tue 15:00 to 16:30 → Wed 10:45 to 12:30 → Thu 08:30 to 09:15/.test(await toasts(pg)), 'one block per day: notice says so — ' + await toasts(pg));
  ok(new Set(series('pD', D(1)).map((r) => r.work_date)).size === series('pD', D(1)).length, 'one part per day in this mode');
  await week(pg); await pg.screenshot({ path: path.join(out, 'gaps-week.png') });
  ok(errs.length === 0, 'no page errors ' + errs.join(';')); await b.close(); srv.close();
  console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
})().catch((e) => { console.error(e); process.exit(1); });
