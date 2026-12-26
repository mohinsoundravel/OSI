import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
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
  const card = await score({ fengal: stormFixture() }, context);
  const before = { events: { fengal: { kind: 'event', caught: true, leadHours: 40, veryHeavy: { warned: 0 }, falseAlerts: 0, cycloneAlerts: 0 } } };
  const now = { events: { fengal: { ...before.events.fengal, leadHours: 18, falseAlerts: 2 } } };
  assert.equal(regressions(before, now).length, 2);
  assert.match(regressions(before, { events: { fengal: { ...now.events.fengal, caught: false } } })[0], /no longer caught/);
  assert.match(regressions(before, { events: {} })[0], /no longer measured/);
  assert.deepEqual(regressions({ events: {} }, card), []);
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
  /* First warning is the rain run of 28 Nov, 52 hours before the 30 Nov 12 UTC landfall. */
  assert.equal(s.leadHours, 52);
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
