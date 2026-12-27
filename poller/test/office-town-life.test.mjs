/* Where idle agents go: office/town-life.js. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { planCampus, campusSpots } from '../../office/campus.js';
import { createTownLife, signLines, dwell } from '../../office/town-life.js';

const roster = JSON.parse(readFileSync(new URL('../../office/roster.json', import.meta.url), 'utf8'));
const cast = [
  { id: 'chair', team: 'lead', roams: true },
  { id: 'al1', team: 'alerts' }, { id: 'ld1', team: 'lead' }, { id: 'mg1', team: 'hq' }, { id: 'sc1', team: 'security' }
];
const town = () => campusSpots(planCampus(roster.buildings));
/* A repeatable stream of numbers in [0, 1). */
const seeded = (seed = 1) => () => (seed = (seed * 48271) % 2147483647) / 2147483647;

test('by day nobody is sent to a bed or onto the sign, and two agents never share a spot', () => {
  const spots = town();
  const life = createTownLife({ spots, cast: roster.cast, rng: seeded(7) });
  const at = new Map();
  for (let round = 0; round < 40; round++) for (const a of roster.cast) {
    const s = life.next(a.id, { night: false, current: at.get(a.id) || null });
    if (s) at.set(a.id, s); else at.delete(a.id);
    if (s) assert.ok(!['bed', 'sign'].includes(s.type), s.id);
    const ids = [...at.values()].map((x) => x.id);
    assert.equal(new Set(ids).size, ids.length, `shared spot after ${a.id}`);
    assert.deepEqual(spots.filter((x) => x.taken).map((x) => x.id).sort(), ids.sort(), 'a left spot stays reserved');
  }
});

test('by day each team leans to its place but also goes elsewhere, the office included', () => {
  const life = createTownLife({ spots: town(), cast, rng: seeded(3) });
  const tally = (id) => {
    const n = {};
    let cur = null;
    for (let i = 0; i < 600; i++) {
      cur = life.next(id, { night: false, current: cur });
      const k = cur ? cur.type : 'office';
      n[k] = (n[k] || 0) + 1;
    }
    life.next(id, { night: true, current: cur });
    return n;
  };
  for (const [id, type] of [['al1', 'seat'], ['ld1', 'stand'], ['mg1', 'stand']]) {
    const n = tally(id);
    assert.ok(Object.entries(n).every(([k, v]) => k === type || v < n[type]), `${id} ${JSON.stringify(n)}`);
    assert.equal(Object.keys(n).length, 6, `${id} ${JSON.stringify(n)}`);
  }
});

test('a full type or a full town is never double booked: the office is the fallback', () => {
  const spots = town().filter((s) => s.type === 'seat').slice(0, 2);
  const life = createTownLife({ spots, cast, rng: seeded(5) });
  const got = cast.filter((a) => !a.roams).map((a) => {
    let s = null;
    for (let i = 0; i < 20 && !s; i++) s = life.next(a.id, { night: false, current: null });
    return s;
  });
  assert.equal(got.filter(Boolean).length, 2);
});

test('at night each agent goes to the same bed of its own, by roster order, west then east, and stays there', () => {
  const spots = town();
  const life = createTownLife({ spots, cast: roster.cast, rng: seeded() });
  const sleepers = roster.cast.filter((a) => !a.roams);
  const homes = sleepers.map((a) => life.next(a.id, { night: true, current: null }));
  assert.deepEqual(homes.map((s) => s.id), spots.filter((s) => s.type === 'bed').slice(0, sleepers.length).map((s) => s.id));
  assert.equal(homes[0].building, 'homes-west');
  assert.equal(homes.at(-1).building, 'homes-east');
  for (const [i, a] of sleepers.entries()) {
    assert.equal(life.homeOf(a.id), homes[i]);
    assert.equal(life.next(a.id, { night: true, current: homes[i] }), homes[i], 'a sleeper is left where it is');
  }
  /* The one who keeps rounds has no bed. */
  assert.equal(life.homeOf(roster.cast.find((a) => a.roams).id), null);
  assert.equal(life.next(roster.cast.find((a) => a.roams).id, { night: true, current: null }), null);
});

test('going home frees the day spot, and a caller that frees a spot gives it to the next agent', () => {
  const spots = town();
  const life = createTownLife({ spots, cast, rng: seeded(11) });
  let s = null;
  while (!s) s = life.next('al1', { night: false, current: null });
  const bed = life.next('al1', { night: true, current: s });
  assert.equal(s.taken, null);
  assert.equal(bed.taken, 'al1');
  /* What the page does on a status change: the agent is pulled back to its desk. */
  bed.taken = null;
  assert.equal(life.next('al1', { night: true, current: null }), bed, 'its own bed again when idle');
});

test('a town with no beds or no spots sends nobody anywhere', () => {
  const life = createTownLife({ spots: [], cast, rng: seeded() });
  assert.equal(life.next('al1', { night: true, current: null }), null);
  assert.equal(life.next('al1', { night: false, current: null }), null);
});

test('dwell times are long enough to be seen and short enough to change', () => {
  for (const s of town().filter((x) => x.type !== 'sign')) {
    for (const rng of [() => 0, () => 0.999]) {
      const ms = dwell(s, rng);
      assert.ok(ms >= 6000 && ms <= 120000, `${s.type} ${ms}`);
    }
  }
});

test('the town sign says only what the board gave', () => {
  assert.deepEqual(signLines({ known: false, busy: 0, total: 18 }),
    ['Busy now: no data', 'Fixes merged: no data', 'Tests: no data', 'Warnings goal: no data', 'Last meeting: no data']);
  assert.deepEqual(signLines({ known: true, busy: 0, total: 18, stats: {}, runstats: null }),
    ['Busy now: 0 of 18', 'Fixes merged: no data', 'Tests: no data', 'Warnings goal: no data', 'Last meeting: no data']);
  assert.deepEqual(signLines({
    known: true, busy: 3, total: 18, meeting: { title: 'Night picks' },
    stats: { fixes: { merged: 2, total: 3, commit: 'abc1234' }, tests: '296/296' },
    runstats: { backlog: [{ run: 'night-1', missed: ['cost'] }, { run: 'night-2', missed: ['warnings', 'cost'] }] }
  }), ['Busy now: 3 of 18', 'Fixes merged: 2/3 at abc1234', 'Tests: 296/296', 'Warnings goal: missed (night-2)', 'Last meeting: Night picks']);
});

test('a warnings goal that is not listed as missed is not reported as met', () => {
  for (const backlog of [[{ run: 'a', missed: ['warnings'] }, { run: 'b' }], [{ run: 'b', missed: ['cost'] }], [], 'junk']) {
    assert.equal(signLines({ known: true, busy: 1, total: 2, runstats: { backlog } })[3], 'Warnings goal: no data');
  }
});

test('sample activity is marked as a sample on the sign', () => {
  assert.equal(signLines({ known: true, sample: true, busy: 10, total: 18 })[0], 'Sample · Busy now: 10 of 18');
});

test('a malformed board row reads as no data and never throws', () => {
  const at = (extra) => signLines({ known: true, busy: 1, total: 2, ...extra });
  for (const missed of [1, {}, 'warnings', 'no-warnings-here', true]) {
    assert.equal(at({ runstats: { backlog: [{ run: 'n', missed }] } })[3], 'Warnings goal: no data', JSON.stringify(missed));
  }
  for (const run of [undefined, null, 7, {}]) assert.equal(at({ runstats: { backlog: [{ run, missed: ['warnings'] }] } })[3], 'Warnings goal: missed', String(run));
  for (const junk of [1, 'x', {}, [], { merged: {}, total: [] }]) {
    assert.equal(at({ stats: { fixes: junk, tests: junk === 'x' ? {} : junk } })[1], 'Fixes merged: no data', JSON.stringify(junk));
  }
  for (const tests of [{}, [], true]) assert.equal(at({ stats: { tests } })[2], 'Tests: no data', JSON.stringify(tests));
  assert.equal(at({ stats: { fixes: { merged: 2, commit: {} } } })[1], 'Fixes merged: 2/—');
  assert.equal(at({ meeting: { title: {} } })[4], 'Last meeting: no data');
});
