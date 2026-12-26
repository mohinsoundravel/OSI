import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EVENTS, addDays, daysBetween, loadContext, loadFixtures, score, scoreEvent, regressions } from '../../backtest/score.mjs';
import { record } from '../../backtest/record.mjs';

const context = await loadContext();
const root = new URL('../../', import.meta.url);

test('committed fixtures: the current rules are no worse than backtest/scorecard.json', async () => {
  const baseline = JSON.parse(await readFile(new URL('backtest/scorecard.json', root), 'utf8'));
  const fixtures = await loadFixtures(new URL('backtest/fixtures', root).pathname);
  assert.deepEqual(regressions(baseline, await score(fixtures, context)), []);
});

/* Synthetic, not history: 160 mm falls on one day in one district, forecast from two days ahead. */
const storm = { id: 'storm', kind: 'event', from: '2030-11-10', to: '2030-11-14' };
function stormFixture(forecastMm = 160) {
  const dates = daysBetween(storm.from, addDays(storm.to, 2));
  const wet = dates.indexOf('2030-11-12');
  return {
    rain: { dates, districts: { Cuddalore: {
      fc: dates.map((_, i) => (i === wet ? [forecastMm, forecastMm, forecastMm] : [2, 2, 2])),
      obs: dates.map((_, i) => (i === wet ? 180 : 3))
    } } }
  };
}

test('scorer: a very heavy day forecast two days ahead is warned with that lead', async () => {
  const s = await scoreEvent(storm, stormFixture(), context);
  assert.equal(s.caught, true);
  assert.deepEqual(s.veryHeavy, { observed: 1, warned: 1, missed: 0, medianLeadDays: 2 });
  /* Issued 10 Nov 13:30 IST, the day began 12 Nov 00:00 IST. */
  assert.equal(s.leadHours, 34.5);
  assert.equal(s.falseAlerts, 0);
});

test('scorer: a forecast under the rule threshold is a miss, a wet forecast on a dry day a false alert', async () => {
  const missed = await scoreEvent(storm, stormFixture(100), context);
  assert.equal(missed.caught, false);
  assert.equal(missed.veryHeavy.missed, 1);

  const dry = stormFixture();
  dry.rain.districts.Cuddalore.obs.fill(3);
  const noisy = await scoreEvent({ ...storm, kind: 'noise' }, dry, context);
  assert.equal(noisy.alerts, 1);
  assert.equal(noisy.falseAlerts, 1);
  assert.equal(noisy.caught, null);
});

test('scorer: an alert below the notification floor warns nobody', async () => {
  const quiet = { ...context, config: { ...context.config, notify: { minSeverity: 'high' } } };
  assert.equal((await scoreEvent(storm, stormFixture(), quiet)).caught, false);
});

test('regressions: a shorter lead, a lost event and a new false alert are each reported', async () => {
  const before = { events: { fengal: { kind: 'event', caught: true, leadHours: 40, veryHeavy: { warned: 0 }, falseAlerts: 0, cycloneAlerts: 0 } } };
  const now = { events: { fengal: { ...before.events.fengal, leadHours: 18, falseAlerts: 2 } } };
  assert.equal(regressions(before, now).length, 2);
  assert.match(regressions(before, { events: { fengal: { ...now.events.fengal, caught: false } } })[0], /no longer caught/);
  assert.match(regressions(before, { events: {} })[0], /no longer measured/);
});

/* API-shaped answers for the recorder: a storm crossing the coast near Puducherry and 130 mm on 30 Nov. */
function fakeArchive(url) {
  const u = new URL(url);
  const n = (u.searchParams.get('latitude') || '').split(',').length;
  const span = () => daysBetween(u.searchParams.get('start_date'), u.searchParams.get('end_date'));
  if (u.host.startsWith('archive')) return Array.from({ length: n }, () => ({ daily: { time: span(), precipitation_sum: span().map((d) => (d === '2024-11-30' ? 150 : 1)) } }));
  if (u.host.startsWith('single-runs')) {
    const from = Date.parse(u.searchParams.get('run') + 'Z');
    const time = Array.from({ length: 96 }, (_, h) => new Date(from + h * 3600000).toISOString().slice(0, 16));
    /* 130 mm in one UTC hour that is 30 November in India. */
    return Array.from({ length: n }, () => ({ hourly: { time, precipitation: time.map((t) => (t === '2024-11-30T06:00' ? 130 : 0)) } }));
  }
  if (u.host.startsWith('flood')) return Array.from({ length: n }, () => ({ daily: { time: span(), river_discharge: span().map(() => 5) } }));
  if (url.includes('geteventlist')) return { features: [{ geometry: { coordinates: [80, 12] }, properties: { eventtype: 'TC', eventid: 7, episodeid: 1, eventname: 'TEST-24', fromdate: '2024-11-29T18:00:00' } }] };
  if (url.includes('getepisodedata')) return { properties: { alertlevel: 'Orange', severitydata: { severity: 100, severitytext: 'Severe' }, source: 'JTWC' } };
  const circle = (key, lng, lat) => ({ properties: { Class: 'Point_Polygon_Point_0', key }, geometry: { type: 'Polygon', coordinates: [[[lng - 0.1, lat], [lng, lat + 0.1], [lng + 0.1, lat], [lng, lat - 0.1], [lng - 0.1, lat]]] } });
  return { features: [
    { properties: { Class: 'Point_Centroid', polygondate: '2024-11-29T18:00:00' }, geometry: { type: 'Point', coordinates: [81.5, 11.9] } },
    circle('11291800', 81.5, 11.9), circle('11301200', 79.8, 11.9)
  ] };
}

test('recorder: its fixture replays through the poller parsers and rules', async () => {
  const fengal = EVENTS.find((e) => e.id === 'fengal');
  const fx = JSON.parse(JSON.stringify(await record(fengal, context, { get: async (url) => fakeArchive(url), gapMs: 0 })));
  assert.ok(JSON.stringify(fx).length < 40_000, 'fixture stays compact');
  const s = await scoreEvent(fengal, fx, context);
  assert.equal(s.caught, true);
  assert.ok(s.cycloneAlerts >= 1);
  assert.equal(s.veryHeavy.observed, context.districts.length);
  assert.equal(s.veryHeavy.medianLeadDays, 2);
  assert.equal(s.coverage, 1);
  /* First warning is the rain run of 28 Nov, 34.5 hours before the rain of 30 Nov began. */
  assert.equal(s.leadHours, 34.5);
});

test('recorder: a missing ECMWF run records nothing rather than a hole that reads as a miss', async () => {
  const get = async (url) => (url.includes('run=2024-11-28') ? { hourly: {} } : fakeArchive(url));
  await assert.rejects(record(EVENTS[0], context, { get, gapMs: 0 }));
});

test('backtest workflow: only the job that runs no repository code can write', async () => {
  const yml = await readFile(new URL('.github/workflows/backtest.yml', root), 'utf8');
  const [recordJob, publishJob] = yml.split(/^ {2}publish:$/m);
  assert.match(yml, /^permissions: \{\}$/m);
  assert.doesNotMatch(recordJob, /contents: write/);
  assert.match(publishJob, /contents: write/);
  assert.doesNotMatch(publishJob, /\b(node|npm|clone|checkout)\b|backtest\/|poller\//);
  assert.doesNotMatch(yml, /secrets\./);
  for (const m of yml.matchAll(/uses:\s*(\S+)/g)) assert.match(m[1], /^actions\/[\w-]+@[0-9a-f]{40}$/);
});

const measured = (over = {}) => ({
  kind: 'event', caught: true, leadHours: 30, districtDays: 800, veryHeavy: { warned: 5, medianLeadDays: 2 },
  falseAlerts: 0, cycloneAlerts: 3, riverAlerts: 24, coverage: 1, gaps: 0, ...over
});
const worse = (was, now) => regressions({ events: { x: measured(was) } }, { events: { x: measured({ ...was, ...now }) } });

test('regressions: river, data-coverage and per-district lead losses are all reported', () => {
  assert.deepEqual(worse({}, {}), []);
  for (const [field, value] of [
    ['riverAlerts', 0], ['districtDays', 1], ['coverage', 0.1], ['gaps', 50],
    ['veryHeavy', { warned: 5, medianLeadDays: 1 }], ['veryHeavy', { warned: 5, medianLeadDays: null }]
  ]) assert.equal(worse({}, { [field]: value }).length, 1, field);
  assert.equal(worse({ caught: false, leadHours: -13.5 }, { leadHours: null }).length, 1, 'a late warning lost altogether');
});

test('regressions: more river or cyclone alerts in a routine window are noise', () => {
  const quiet = { kind: 'noise', caught: null, leadHours: null, cycloneAlerts: 0, riverAlerts: 0 };
  assert.equal(worse(quiet, { riverAlerts: 40 }).length, 1);
  assert.equal(worse(quiet, { cycloneAlerts: 9 }).length, 1);
});

test('regressions: an event with a fixture but no baseline entry fails instead of passing unchecked', () => {
  assert.deepEqual(regressions({ events: {} }, { events: { fengal: measured() } }), ['fengal: not in scorecard.json']);
});

test('--write prints what got worse before it replaces the baseline', (t) => {
  /* A copy of the harness, so the committed baseline is not touched. */
  const tmp = mkdtempSync(path.join(tmpdir(), 'osi-bt-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  for (const dir of ['backtest', 'poller', 'config']) cpSync(new URL(dir, root).pathname, path.join(tmp, dir), { recursive: true });
  const baseline = path.join(tmp, 'backtest/scorecard.json');
  const card = JSON.parse(readFileSync(baseline, 'utf8'));
  card.events.routine.coverage = 2;
  writeFileSync(baseline, JSON.stringify(card));
  const r = spawnSync(process.execPath, [path.join(tmp, 'backtest/score.mjs'), '--write'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /routine: forecast coverage 2 -> 1/);
  assert.equal(JSON.parse(readFileSync(baseline, 'utf8')).events.routine.coverage, 1);
});

test('scorer: a rule the config holds back warns nobody, as in the poller', async () => {
  for (const override of [{ enabled: false }, { minSeverity: 'high' }]) {
    const held = { ...context, config: { ...context.config, ruleOverrides: { rain_imd_category: override } } };
    const s = await scoreEvent(storm, stormFixture(), held);
    assert.equal(s.veryHeavy.warned, 0, JSON.stringify(override));
    assert.equal(s.caught, false);
  }
});

test('scorer: a warning that arrives after the rain began is late, not a catch', async () => {
  /* Only the run of the day itself sees the rain. */
  const fx = stormFixture();
  fx.rain.districts.Cuddalore.fc[fx.rain.dates.indexOf('2030-11-12')] = [160, 40, 40];
  const s = await scoreEvent(storm, fx, context);
  assert.equal(s.late, true);
  assert.equal(s.caught, false);
  assert.equal(s.leadHours, -13.5);
  assert.equal(s.veryHeavy.warned, 0);
  /* A later landfall does not make it timely: the rain had already started. */
  assert.equal((await scoreEvent({ ...storm, landfall: '2030-11-13T00:00:00Z' }, fx, context)).caught, false);
  assert.equal((await scoreEvent(storm, stormFixture(), context)).late, false);
});

test('scorecard: names the rules it does not replay', async () => {
  const { notReplayed } = await score({}, context);
  for (const rule of ['sachet_official', 'sea_state', 'reservoir_release', 'reservoir_full', 'heat_imd_criteria']) assert.ok(notReplayed?.includes(rule), rule);
  for (const rule of ['rain_imd_category', 'river_discharge', 'cyclone_track']) assert.ok(!notReplayed.includes(rule), rule);
});

test('backtest publish: refuses too many files or too many bytes', async (t) => {
  const yml = await readFile(new URL('.github/workflows/backtest.yml', root), 'utf8');
  const step = yml.split('- name: Validate the recording')[1].split('      - name:')[0];
  const script = step.split('run: |\n')[1].replace(/^ {10}/gm, '');
  const run = (files) => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'osi-bt-'));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    mkdirSync(path.join(tmp, 'in/fixtures'), { recursive: true });
    for (const [name, size] of files) writeFileSync(path.join(tmp, 'in', name), JSON.stringify('x'.repeat(size)));
    return spawnSync('bash', ['--noprofile', '--norc', '-euo', 'pipefail', '-c', script], { encoding: 'utf8', env: { PATH: process.env.PATH, RUNNER_TEMP: tmp } });
  };
  const good = run([['scorecard.json', 1], ['fixtures/routine.json', 1]]);
  assert.equal(good.status, 0, good.stderr);
  assert.match(run(Array.from({ length: 30 }, (_, i) => [`fixtures/e${i}.json`, 1])).stderr, /refused: .*files/);
  assert.match(run(Array.from({ length: 4 }, (_, i) => [`fixtures/e${i}.json`, 1.5 * 1024 * 1024])).stderr, /refused: .*bytes in all/);
});

test('scorer: raising the rule threshold does not move the observed yardstick', (t) => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'osi-bt-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  for (const dir of ['backtest', 'poller', 'config']) cpSync(new URL(dir, root).pathname, path.join(tmp, dir), { recursive: true });
  /* 130 mm forecast two days ahead and observed: very heavy by IMD, under a threshold raised to 150. */
  const fx = stormFixture(130);
  fx.rain.dates = daysBetween('2024-11-26', '2024-12-05');
  const wet = fx.rain.dates.indexOf('2024-11-30');
  fx.rain.districts.Cuddalore = {
    fc: fx.rain.dates.map((_, i) => (i === wet ? [130, 130, 130] : [2, 2, 2])),
    obs: fx.rain.dates.map((_, i) => (i === wet ? 130 : 3))
  };
  writeFileSync(path.join(tmp, 'backtest/fixtures/fengal.json'), JSON.stringify(fx));
  const run = (...args) => spawnSync(process.execPath, [path.join(tmp, 'backtest/score.mjs'), ...args], { encoding: 'utf8' });
  assert.equal(run('--write').status, 0);

  const rules = path.join(tmp, 'poller/sources/openmeteo.mjs');
  const source = readFileSync(rules, 'utf8');
  assert.match(source, /veryHeavy: 115\.6/);
  writeFileSync(rules, source.replace('veryHeavy: 115.6', 'veryHeavy: 150'));
  const r = run('--out', path.join(tmp, 'card.json'));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /fengal: no longer caught/);
  const { veryHeavy } = JSON.parse(readFileSync(path.join(tmp, 'card.json'), 'utf8')).events.fengal;
  assert.deepEqual([veryHeavy.observed, veryHeavy.missed], [1, 1], 'the day is still very heavy, and missed');
});
