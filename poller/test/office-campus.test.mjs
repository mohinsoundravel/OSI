/** The 3D office's pure parts: where its roster comes from and where people can walk. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkRoster, loadRoster } from '../../office/roster.js';
import { planCampus, createNav, campusSpots, campusSolids } from '../../office/campus.js';

const read = (f) => readFileSync(new URL(`../../office/${f}`, import.meta.url), 'utf8');
const file = JSON.parse(read('roster.json'));
/* The same markers `pipeline.mjs roster sync` rewrites. */
const builtIn = JSON.parse(read('index.html').match(/\/\* roster:start \*\/\s*const BUILTIN_ROSTER = ([\s\S]*?);\s*\/\* roster:end \*\//)[1]);
const respond = (body, status = 200) => async () => new Response(body, { status });

test('the built-in roster equals the generated file', () => {
  assert.deepEqual(builtIn, file);
  assert.doesNotThrow(() => checkRoster(file));
});

test('the roster comes from roster.json when it can be read', async () => {
  const other = structuredClone(file);
  other.cast[0].name = 'Someone Else';
  const got = await loadRoster(builtIn, respond(JSON.stringify(other)));
  assert.equal(got.source, 'roster.json');
  assert.equal(got.roster.cast[0].name, 'Someone Else');
});

test('a missing, broken or unusable roster.json falls back to the built-in copy', async () => {
  const bad = (edit) => { const r = structuredClone(file); edit(r); return respond(JSON.stringify(r)); };
  const cases = [
    respond('not found', 404), respond('{'), async () => { throw new Error('offline'); },
    bad((r) => { r.cast = []; }),
    bad((r) => { r.cast[0].team = 'nobody'; }),
    bad((r) => { r.cast[0].body = '../secret'; }),
    bad((r) => { r.cast[1].id = r.cast[0].id; }),
    bad((r) => { r.teams.hq.color = 'red" onload="x'; }),
    bad((r) => { r.teams.hq.building = 'moon'; }),
    bad((r) => { delete r.buildings.office; }),
    bad((r) => { r.buildings.cafe.kind = '<b>'; }),
    bad((r) => { r.buildings.cafe.doors[0].side = 'up'; }),
    bad((r) => { r.buildings.cafe.doors[0].at = null; }),
    bad((r) => { r.buildings.square.doors[1].side = 'w'; }),
    bad((r) => { r.buildings.cafe.spots.seat = 31; }),
    bad((r) => { r.buildings.cafe.spots.seat = 1.5; }),
    bad((r) => { r.cast.forEach((a) => { delete a.roams; }); })
  ];
  for (const fetcher of cases) {
    const got = await loadRoster(builtIn, fetcher);
    assert.equal(got.source, 'built-in');
    assert.deepEqual(got.roster, builtIn);
  }
});

/* Buildings on every side, to prove a new one needs only a line of data. */
const office = file.buildings.office;
const beside = { office, hq: { label: 'HQ', at: [27, 0], size: [18, 14] } };
const around = {
  ...beside,
  east: { label: 'East', at: [50, -8], size: [8, 8] },
  west: { label: 'West', at: [-26, 0], size: [10, 10] },
  south: { label: 'South', at: [0, 22], size: [12, 8] },
  north: { label: 'North', at: [-4, -22], size: [12, 8] }
};
const crosses = (a, b, r) => {
  for (let s = 0; s <= 200; s++) {
    const x = a[0] + ((b[0] - a[0]) * s) / 200;
    const z = a[1] + ((b[1] - a[1]) * s) / 200;
    if (x > r.x - r.w / 2 && x < r.x + r.w / 2 && z > r.z - r.d / 2 && z < r.z + r.d / 2) return true;
  }
  return false;
};

const solidWalls = (plan) => plan.sites.flatMap((s) => [...s.walls, ...s.lowWalls].flatMap((w) => w.segments));
/* The town as the page builds it: furniture and trees in the way. */
const town = () => {
  const plan = planCampus(file.buildings);
  const nav = createNav(plan);
  for (const s of campusSolids(plan)) nav.block(s.x, s.z, s.w, s.d);
  return { plan, nav };
};

test('the town has the spots its data asks for, inside their buildings', () => {
  const { plan } = town();
  const spots = campusSpots(plan);
  assert.equal(new Set(spots.map((s) => s.id)).size, spots.length);
  const count = {};
  for (const s of spots) {
    count[`${s.building} ${s.type}`] = (count[`${s.building} ${s.type}`] || 0) + 1;
    const { rect } = plan.sites.find((b) => b.id === s.building);
    for (const [x, z] of [[s.x, s.z], [s.approach.x, s.approach.z]]) assert.ok(x > rect.x0 && x < rect.x1 && z > rect.z0 && z < rect.z1, `${s.id} is outside`);
    assert.ok(['sit', 'idle', 'interact'].includes(s.act) && s.label && Number.isFinite(s.rot) && s.taken === null, s.id);
  }
  assert.deepEqual(count, Object.fromEntries(Object.entries(file.buildings).flatMap(([id, b]) => Object.entries(b.spots || {}).map(([type, n]) => [`${id} ${type}`, n]))));
  assert.ok(spots.filter((s) => s.type === 'bed').length >= 22, 'a bed for every agent the roster may hold');
});

test('every town spot can be walked to from the office and back, through doors only', () => {
  const { plan, nav } = town();
  const walls = solidWalls(plan);
  /* In front of an office desk. */
  const desk = [-6, 1];
  for (const s of campusSpots(plan)) {
    const to = [s.approach.x, s.approach.z];
    assert.ok(nav.walkable(...to), `${s.id} approach is blocked`);
    for (const [a, b] of [[desk, to], [to, desk]]) {
      assert.ok(nav.reachable(a, b), `${s.id} unreachable`);
      const pts = [a, ...nav.findPath(a, b)];
      for (let i = 1; i < pts.length; i++) for (const w of walls) assert.ok(!crosses(pts[i - 1], pts[i], w), `${s.id}: through a wall at ${w.x},${w.z}`);
    }
  }
});

test('the park and square are open, the small buildings have low walls, and streets cross no wall', () => {
  const { plan, nav } = town();
  const site = (id) => plan.sites.find((s) => s.id === id);
  for (const id of ['park', 'square']) assert.deepEqual([site(id).open, site(id).walls, site(id).lowWalls], [true, [], []]);
  for (const id of ['cafe', 'library', 'homes-west', 'homes-east']) {
    assert.equal(site(id).walls.length, 0, id);
    assert.equal(site(id).lowWalls.length, 4, id);
  }
  for (const id of ['office', 'hq']) assert.equal(site(id).walls.length, 4, id);
  assert.deepEqual(site('office').doors.map((d) => d.side), ['s']);
  const { rect } = site('park');
  assert.ok(nav.walkable(rect.x0 + 0.3, (rect.z0 + rect.z1) / 2), 'open ground is walkable to its edge');
  for (const { id, points } of plan.paths) {
    for (let i = 1; i < points.length; i++) for (const w of solidWalls(plan)) assert.ok(!crosses(points[i - 1], points[i], w), `${id} runs into a wall`);
  }
});

test('every building is reachable from the office through doors, never through a wall', () => {
  for (const buildings of [file.buildings, beside, around]) {
    const plan = planCampus(buildings);
    const nav = createNav(plan);
    const walls = solidWalls(plan);
    for (const site of plan.sites) {
      for (const to of [site.at, [site.rect.x0 + 1, site.rect.z0 + 1], [site.rect.x1 - 1, site.rect.z1 - 1]]) {
        const from = [-6, 1];
        assert.ok(nav.reachable(from, to), `${site.id} ${to} unreachable`);
        const pts = [from, ...nav.findPath(from, to)];
        for (let i = 1; i < pts.length; i++) {
          for (const w of walls) assert.ok(!crosses(pts[i - 1], pts[i], w), `path to ${site.id} ${to} goes through a wall at ${w.x},${w.z}`);
        }
      }
    }
  }
});

test('outside the buildings only the paths are walkable', () => {
  const nav = createNav(planCampus(beside));
  assert.ok(nav.walkable(16, 1.6), 'the path to HQ');
  for (const [x, z] of [[16, -5], [0, 12], [45, 0], [14.1, -4]]) assert.ok(!nav.walkable(x, z), `${x},${z} is grass or wall`);
});
