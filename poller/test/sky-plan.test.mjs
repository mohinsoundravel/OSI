/* Local-time grouping is checked in India Standard Time (no daylight saving). */
process.env.TZ = 'Asia/Kolkata';
const { test } = await import('node:test');
const assert = (await import('node:assert/strict')).default;
const plan = await import('../../src/app/sky-plan.js');

const H = 3600000;
/* 2026-12-29 10:00 IST */
const NOW = Date.parse('2026-12-29T04:30:00Z');
const at = (iso) => Date.parse(iso);
const pass = (over) => ({ id: '25544', name: 'ISS (ZARYA)', start: NOW + H, end: NOW + H + 6 * 60000, durationS: 360,
  startAz: 315, startEl: 10, maxT: NOW + H + 180000, maxEl: 62, maxAz: 225, endAz: 135, endEl: 10, mag: -3.1, ...over });

test('directions read as words, appearing side first', () => {
  assert.equal(plan.passWords(pass()), 'Appears in the NW, low (10°) → climbs to 62° in the SW → sets in the SE');
  assert.equal(plan.compassName(315), 'north-west');
  assert.equal(plan.compassName(-90), 'west');
  assert.match(plan.passWords(pass({ startEl: 38, maxEl: 39 })), /^Appears in the NW, already 38° up → highest 39° in the SW/);
});

test('a pass that fades into shadow says so; without the field it sets or leaves view', () => {
  assert.match(plan.passWords(pass({ fades: true, endEl: 35 })), /→ fades into shadow at 35° in the SE$/);
  assert.match(plan.passWords(pass({ endEl: 30 })), /→ leaves view at 30° in the SE$/);
  assert.match(plan.passWords(pass({ fades: false, endEl: 10 })), /→ sets in the SE$/);
});

test('passes group by night in local time; after midnight but before dawn is still the same night', () => {
  const ps = [
    pass({ id: 'a', start: at('2026-12-29T13:10:00Z'), end: at('2026-12-29T13:15:00Z') }), // 18:40 today
    pass({ id: 'b', start: at('2026-12-29T19:00:00Z'), end: at('2026-12-29T19:05:00Z') }), // 00:30 tomorrow
    pass({ id: 'c', start: at('2026-12-29T23:30:00Z'), end: at('2026-12-29T23:35:00Z') }), // 05:00 tomorrow
    pass({ id: 'd', start: at('2026-12-30T01:00:00Z'), end: at('2026-12-30T01:05:00Z') }), // 06:30 tomorrow
    pass({ id: 'e', start: at('2026-12-30T13:00:00Z'), end: at('2026-12-30T13:04:00Z') }), // 18:30 tomorrow
    pass({ id: 'f', start: at('2026-12-31T00:00:00Z'), end: at('2026-12-31T00:04:00Z') }), // 05:30 Thursday, still Wednesday night
    pass({ id: 'g', start: at('2026-12-31T13:00:00Z'), end: at('2026-12-31T13:04:00Z') }) // 18:30 Thursday
  ];
  const groups = plan.groupByNight(ps.slice().reverse(), NOW);
  assert.deepEqual(groups.map((g) => [g.label, g.passes.map((p) => p.id).join('')]),
    [['Tonight', 'abc'], ['Tomorrow morning', 'd'], ['Tomorrow night', 'ef'], ['Thursday night', 'g']]);
  /* At 20:00, a 00:30 pass is tonight. */
  const evening = at('2026-12-29T14:30:00Z'); // 20:00
  assert.equal(plan.nightLabel(at('2026-12-29T19:00:00Z'), evening), 'Tonight');
  assert.equal(plan.nightLabel(at('2026-12-30T01:00:00Z'), evening), 'Tomorrow morning');
  /* At 01:30, the rest of the night is "Tonight", the next evening "This evening". */
  const late = at('2026-12-29T20:00:00Z'); // 01:30 on the 30th
  assert.equal(plan.nightLabel(at('2026-12-29T23:30:00Z'), late), 'Tonight');
  assert.equal(plan.nightLabel(at('2026-12-30T01:00:00Z'), late), 'This morning');
  assert.equal(plan.nightLabel(at('2026-12-30T13:00:00Z'), late), 'This evening');
});

test('screen angle falls back to window.orientation (iOS before 16.4)', () => {
  assert.equal(plan.screenAngle({ orientation: { angle: 90 } }, { orientation: -90 }), 90);
  assert.equal(plan.screenAngle({}, { orientation: -90 }), 270);
  assert.equal(plan.screenAngle({}, { orientation: 90 }), 90);
  assert.equal(plan.screenAngle({}, {}), 0);
});

test('chart labels for a pass that starts high do not overlap each other or leave the chart', () => {
  const bounds = { w: 256, h: 256 };
  /* Start at 46 deg in the N, highest 67 deg just beside it: the case that read "Appears67°(46° up)". */
  const start = [128, 128 - 48];
  const top = [138, 128 - 26];
  const pts = [start, [133, 92], top, [150, 120], [170, 150]];
  const a = plan.placeLabel(start[0], start[1], 'Appears here (46° up)', 9, { bounds, avoid: [{ x: top[0] - 6, y: top[1] - 6, w: 12, h: 12 }], points: pts, away: [128, 128], gap: 8 });
  const b = plan.placeLabel(top[0], top[1], '67°', 9, { bounds, avoid: [a.box, { x: start[0] - 6, y: start[1] - 6, w: 12, h: 12 }], points: pts, away: [128, 128], gap: 8 });
  assert.ok(!plan.boxesOverlap(a.box, b.box), JSON.stringify([a, b]));
  for (const box of [a.box, b.box]) assert.ok(box.x >= 1 && box.y >= 1 && box.x + box.w <= 255 && box.y + box.h <= 255, JSON.stringify(box));
  /* Near the edge it turns inward instead of running off the chart. */
  const edge = plan.placeLabel(250, 128, 'Appears here', 9, { bounds, away: [128, 128] });
  assert.equal(edge.anchor, 'end');
});

test('Bright only keeps magnitude 1.5 or brighter, else 40 deg up, and counts which rule kept each', () => {
  const r = plan.brightOnly([pass({ mag: -2 }), pass({ mag: 2.5, maxEl: 80 }), pass({ mag: undefined, maxEl: 45 }), pass({ mag: undefined, maxEl: 25 }), pass({ mag: 1.5 })]);
  assert.equal(r.kept.length, 3);
  assert.equal(r.byMag, 2);
  assert.equal(r.byEl, 1);
});

test('hero line counts down to the next pass and switches to "Now" during one', () => {
  const p = pass({ start: NOW + 2 * H + 14 * 60000 });
  assert.equal(plan.heroText(p, NOW).lead, 'ISS in 2 h 14 min, look north-west (NW)');
  assert.equal(plan.heroText(p, p.start - 200000).lead, 'ISS in 3 min 20 s, look north-west (NW)');
  const live = plan.heroText(pass({ start: NOW - 60000, end: NOW + 60000 }), NOW, { az: 225, el: 54.4 });
  assert.equal(live.live, true);
  assert.equal(live.lead, 'Now: ISS, look SW (south-west), 54° up');
  const ps = [pass({ start: NOW + H }), pass({ id: 'x', start: NOW - 60000, end: NOW + 60000 })];
  assert.equal(plan.heroPass(ps, NOW).id, 'x');
  assert.equal(plan.heroPass([pass({ start: NOW - 2 * H, end: NOW - H })], NOW), null);
});

test('turn hints point the short way round', () => {
  assert.equal(plan.turnHint(315, 0).text, 'Turn left 45°');
  assert.equal(plan.turnHint(5, 358).text, 'Ahead of you');
  assert.equal(plan.turnHint(90, 30).text, 'Turn right 60°');
  assert.equal(plan.turnHint(180, 0).text, 'Behind you: turn around');
});

test('look angle interpolates along a track across north', () => {
  const tr = [{ t: 0, az: 350, el: 10 }, { t: 10000, az: 10, el: 20 }];
  const l = plan.lookAt(tr, 5000);
  assert.equal(Math.round(l.az), 0);
  assert.equal(l.el, 15);
});

test('calendar file: UTC times, summary with the direction, 5-minute alarm, CRLF, folded lines', () => {
  const p = pass({ start: at('2026-12-29T13:10:05Z'), end: at('2026-12-29T13:16:00Z') });
  const ics = plan.passIcs(p, at('2026-12-29T04:30:00Z'));
  const lines = ics.split('\r\n');
  assert.equal(lines[0], 'BEGIN:VCALENDAR');
  assert.ok(lines.includes('DTSTART:20261229T131005Z'));
  assert.ok(lines.includes('DTEND:20261229T131600Z'));
  assert.ok(lines.includes('DTSTAMP:20261229T043000Z'));
  assert.ok(lines.includes('SUMMARY:ISS pass\\, look NW'));
  assert.ok(lines.includes('TRIGGER:-PT5M'));
  assert.ok(lines.includes('BEGIN:VALARM') && lines.includes('END:VALARM'));
  assert.equal(lines.at(-2), 'END:VCALENDAR');
  assert.ok(!/\n(?<!\r)/.test(ics.replace(/\r\n/g, '')), 'bare LF');
  for (const l of lines) assert.ok(new TextEncoder().encode(l).length <= 75, `line too long: ${l}`);
  /* Unfolded, the description keeps the directions. */
  assert.match(ics.replace(/\r\n /g, ''), /DESCRIPTION:Appears in the NW\\, low \(10°\) → climbs to 62° in the SW → sets in the SE\. Magnitude about -3\.1\./);
  assert.doesNotMatch(ics, /LOCATION|GEO:/, 'no location in the file');
  assert.equal(plan.icsFileName(p), 'iss-pass-20261229T1310.ics');
});

test('sample sky city: only allow-listed names, rounded coordinates, anything else is no sample', () => {
  const c = plan.sampleCity('?sky=chennai');
  assert.deepEqual(c, { id: 'chennai', name: 'Chennai', lat: 13.08, lng: 80.27 });
  assert.equal(plan.sampleCity('?sky=New-York').name, 'New York');
  assert.equal(plan.sampleCity('?x=1&sky=BENGALURU').id, 'bengaluru');
  for (const q of ['?sky=1', '?sky=', '', '?sky=paris', '?sky=__proto__', '?sky=constructor', '?city=chennai']) assert.equal(plan.sampleCity(q), null, q);
  for (const city of Object.values(plan.SAMPLE_CITIES)) {
    assert.ok(Math.abs(city.lat) <= 90 && Math.abs(city.lng) <= 180, city.name);
    assert.equal(Math.round(city.lat * 100) / 100, city.lat, `${city.name} lat rounded`);
    assert.equal(Math.round(city.lng * 100) / 100, city.lng, `${city.name} lng rounded`);
  }
  /* The returned object is a copy: changing it never changes the list. */
  plan.sampleCity('?sky=chennai').lat = 0;
  assert.equal(plan.SAMPLE_CITIES.chennai.lat, 13.08);
});

test('satellite data age reads in words', () => {
  assert.equal(plan.ageWords(30 * 1000), 'just now');
  assert.equal(plan.ageWords(25 * 60000), '25 min ago');
  assert.equal(plan.ageWords(3 * H + 10 * 60000), '3 h ago');
  assert.equal(plan.ageWords(50 * H), '2 days ago');
  assert.equal(plan.ageWords(NaN), null);
});

test('preview position runs from where the pass appears to where it leaves', () => {
  const tr = [{ t: 1000, az: 350, el: 10 }, { t: 2000, az: 10, el: 60 }, { t: 3000, az: 90, el: 10 }];
  assert.deepEqual(plan.previewAt(tr, 0), { az: 350, el: 10 });
  const mid = plan.previewAt(tr, 0.5);
  assert.equal(Math.round(mid.az), 10);
  assert.equal(mid.el, 60);
  assert.deepEqual(plan.previewAt(tr, 1), { az: 90, el: 10 });
  assert.deepEqual(plan.previewAt(tr, 7), { az: 90, el: 10 }, 'clamped past the end');
  assert.equal(plan.previewAt([], 0.5), null);
});

test('the next ISS pass is named with its time when the hero line is about another satellite', () => {
  const fmt = (t) => `T${(t - NOW) / H}`;
  const hst = pass({ id: '20580', name: 'HST', start: NOW + H });
  const iss = pass({ start: NOW + 5 * H });
  assert.equal(plan.nextIssLine([hst, iss], NOW, fmt), 'Next ISS pass: T5');
  assert.equal(plan.nextIssLine([iss], NOW, fmt), null, 'the hero line already names it, with its time');
  assert.equal(plan.nextIssLine([pass({ start: NOW - 60000, end: NOW + 60000 }), hst], NOW, fmt), null, 'in progress: the hero says Now');
  assert.equal(plan.nextIssLine([hst], NOW, fmt), 'No ISS pass you can see in this window');
  assert.equal(plan.nextIssLine([], NOW, fmt), null, 'nothing at all: the hero line says so');
});

test('after the ISS button the hero is the ISS pass, or says plainly there is none and names the next', () => {
  const hst = pass({ id: '20580', name: 'HST', start: NOW + H });
  const css = pass({ id: '48274', name: 'CSS (TIANHE)', start: NOW + 2 * H });
  const iss = pass({ start: NOW + 30 * H });
  assert.deepEqual(plan.issFirstHero([hst, css, iss], NOW, 36), { pass: iss, note: '' });
  const now = pass({ start: NOW - 60000, end: NOW + 60000 });
  assert.equal(plan.issFirstHero([hst, now, iss], NOW, 36).pass, now, 'one in progress comes first');
  assert.deepEqual(plan.issFirstHero([hst, css], NOW, 36), { pass: hst, note: 'No ISS pass you can see in the next 36 h; next visible: HST' });
  assert.deepEqual(plan.issFirstHero([hst], NOW, 36, true), { pass: hst, note: 'No bright ISS pass you can see in the next 36 h; next visible: HST' });
  assert.deepEqual(plan.issFirstHero([], NOW, 36), { pass: null, note: '' }, 'nothing at all: the hero line says so');
});
