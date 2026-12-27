/** The 3D office's pure parts: where its roster comes from and where people can walk. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkRoster, loadRoster } from '../../office/roster.js';
import { planCampus, createNav } from '../../office/campus.js';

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

test('every building is reachable from the office through doors, never through a wall', () => {
  for (const buildings of [file.buildings, beside, around]) {
    const plan = planCampus(buildings);
    const nav = createNav(plan);
    const walls = plan.sites.flatMap((s) => s.walls.flatMap((w) => w.segments));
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
