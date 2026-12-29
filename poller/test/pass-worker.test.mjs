import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

/*
 * src/pass-worker.js searches only dark samples and skips samples where a satellite is far
 * below the horizon. It must find the same passes as the exhaustive search it replaced, kept
 * frozen in fixtures/pass-worker-reference.js.
 */
const root = new URL('../../', import.meta.url);
const vendor = await readFile(new URL('src/vendor/satellite.min.js', root), 'utf8');
const newSource = await readFile(new URL('src/pass-worker.js', root), 'utf8');
const oldSource = await readFile(new URL('fixtures/pass-worker-reference.js', import.meta.url), 'utf8');

function loadWorker(source) {
  const out = [];
  const ctx = vm.createContext({ Date, Math, Number, Array, Object, JSON, Int32Array, Float64Array, Error, Infinity, NaN, isNaN, isFinite, parseFloat, parseInt });
  ctx.self = ctx;
  ctx.postMessage = (msg) => out.push(msg);
  ctx.importScripts = (p) => {
    assert.equal(p, 'vendor/satellite.min.js');
    vm.runInContext(vendor, ctx);
  };
  vm.runInContext(source, ctx);
  let calls = 0;
  const propagate = ctx.satellite.propagate;
  ctx.satellite.propagate = (...args) => { calls++; return propagate(...args); };
  return {
    run(msg) {
      calls = 0;
      out.length = 0;
      ctx.onmessage({ data: msg });
      assert.equal(out.length, 1);
      return { passes: out[0].passes, calls };
    },
    satellite: ctx.satellite
  };
}

const tleText = await readFile(new URL('fixtures/pass-tles.txt', import.meta.url), 'utf8');
const lines = tleText.split('\n').filter((l) => l.trim() && !l.startsWith('#'));
const sats = [];
for (let i = 0; i + 2 < lines.length + 1; i += 3) {
  sats.push({ id: lines[i + 1].slice(2, 7).trim(), name: lines[i].trim(), l1: lines[i + 1], l2: lines[i + 2] });
}

const DEC = Date.UTC(2026, 11, 29, 0, 0, 0);
const JUNE = Date.UTC(2027, 5, 15, 0, 0, 0);
const cases = [
  { label: 'Chennai', observer: { lat: 13.08, lng: 80.27 }, start: DEC },
  { label: 'Theni', observer: { lat: 10.01, lng: 77.48, heightM: 300 }, start: DEC },
  { label: '60N 10E, June', observer: { lat: 60, lng: 10 }, start: JUNE },
  { label: '60N 10E, December', observer: { lat: 60, lng: 10 }, start: DEC }
];

const oldWorker = loadWorker(oldSource);
const newWorker = loadWorker(newSource);
const results = cases.map((c) => {
  const msg = { type: 'passes', requestId: 1, observer: c.observer, start: c.start, hours: 36, sats };
  return { ...c, old: oldWorker.run(msg), new: newWorker.run(msg) };
});

test('the TLE fixture has ISS, CSS, Hubble and MEO/GEO/HEO orbits', () => {
  assert.ok(sats.length >= 33, `${sats.length} satellites`);
  for (const id of ['25544', '48274', '20580']) assert.ok(sats.some((s) => s.id === id), id);
  const slow = sats.filter((s) => parseFloat(s.l2.slice(52, 63)) < 11);
  assert.ok(slow.length >= 3, 'needs satellites under 11 rev/day');
  const slowIds = new Set(slow.map((s) => s.id));
  const slowPasses = results.flatMap((r) => r.old.passes).filter((p) => slowIds.has(p.id));
  assert.ok(slowPasses.length >= 3, 'the slow orbits have passes to compare');
});

for (const r of results) {
  test(`same visible passes as the exhaustive search: ${r.label}`, () => {
    const a = r.old.passes;
    const b = r.new.passes;
    assert.ok(a.length > 0, 'the reference finds passes');
    assert.equal(b.length, a.length, 'pass count');
    for (let i = 0; i < a.length; i++) {
      const p = a[i];
      const q = b.find((x) => x.id === p.id && Math.abs(x.start - p.start) <= 3000);
      assert.ok(q, `pass of ${p.name} at ${new Date(p.start).toISOString()} found`);
      assert.ok(Math.abs(q.end - p.end) <= 3000, `${p.name} end`);
      assert.ok(Math.abs(q.maxEl - p.maxEl) <= 1, `${p.name} max elevation`);
      for (const key of Object.keys(p)) assert.ok(key in q, `field ${key}`);
      assert.equal(q.mag === null, p.mag === null, `${p.name} magnitude`);
      if (p.mag !== null) assert.ok(Math.abs(q.mag - p.mag) <= 0.1, `${p.name} magnitude`);
    }
  });
}

test('propagates far fewer times than the exhaustive search', () => {
  const oldCalls = results.reduce((s, r) => s + r.old.calls, 0);
  const newCalls = results.reduce((s, r) => s + r.new.calls, 0);
  assert.ok(newCalls * 8 < oldCalls, `old ${oldCalls} SGP4 calls, new ${newCalls}`);
});

test('fades marks a pass that ends in the Earth\'s shadow, high in a dark sky', () => {
  const all = results.flatMap((r) => r.new.passes.map((p) => ({ ...p, observer: r.observer })));
  const fading = all.filter((p) => p.fades);
  assert.ok(fading.length > 0, 'some passes fade into shadow');
  assert.ok(fading.length < all.length, 'others set or meet dawn');
  for (const p of all) {
    assert.ok(p.fades === undefined || p.fades === true);
    /* Just after the end (within the 2 s refinement), say why it ended. */
    const s = newWorker.satellite;
    const rec = s.twoline2satrec(sats.find((x) => x.id === p.id).l1, sats.find((x) => x.id === p.id).l2);
    const date = new Date(p.end + 2000);
    const pv = s.propagate(rec, date);
    const gmst = s.gstime(date);
    const obs = { latitude: p.observer.lat * Math.PI / 180, longitude: p.observer.lng * Math.PI / 180, height: (p.observer.heightM || 0) / 1000 };
    const el = s.ecfToLookAngles(obs, s.eciToEcf(pv.position, gmst)).elevation * 180 / Math.PI;
    if (!p.fades) continue;
    assert.ok(el >= 9.5, `${p.name} still up when it fades (${el.toFixed(1)} deg)`);
    /* ...and inside the shadow cylinder (Sun direction to about 1 deg is plenty here). */
    const d = date.getTime() / 86400000 - 10957.5;
    const g = (357.529 + 0.98560028 * d) * Math.PI / 180;
    const L = (280.459 + 0.98564736 * d + 1.915 * Math.sin(g)) * Math.PI / 180;
    const eps = 23.439 * Math.PI / 180;
    const sun = [Math.cos(L), Math.cos(eps) * Math.sin(L), Math.sin(eps) * Math.sin(L)];
    const r = [pv.position.x, pv.position.y, pv.position.z];
    const along = r[0] * sun[0] + r[1] * sun[1] + r[2] * sun[2];
    const off = Math.hypot(r[0] - along * sun[0], r[1] - along * sun[1], r[2] - along * sun[2]);
    assert.ok(along < 0 && off < 6378.137 + 15, `${p.name} in shadow when it fades`);
  }
});
