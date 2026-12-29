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

test('passes group by night in local time', () => {
  const ps = [
    pass({ id: 'a', start: at('2026-12-29T13:10:00Z'), end: at('2026-12-29T13:15:00Z') }), // 18:40 today
    pass({ id: 'b', start: at('2026-12-29T23:30:00Z'), end: at('2026-12-29T23:35:00Z') }), // 05:00 tomorrow
    pass({ id: 'c', start: at('2026-12-30T00:10:00Z'), end: at('2026-12-30T00:15:00Z') }), // 05:40 tomorrow
    pass({ id: 'd', start: at('2026-12-30T13:00:00Z'), end: at('2026-12-30T13:04:00Z') }), // 18:30 tomorrow
    pass({ id: 'e', start: at('2026-12-31T00:00:00Z'), end: at('2026-12-31T00:04:00Z') }) // 05:30 Thursday
  ];
  const groups = plan.groupByNight(ps.slice().reverse(), NOW);
  assert.deepEqual(groups.map((g) => [g.label, g.passes.map((p) => p.id).join('')]),
    [['Tonight', 'a'], ['Tomorrow morning', 'bc'], ['Tomorrow evening', 'd'], ['Thursday morning', 'e']]);
  /* After midnight, the same morning is "This morning". */
  const late = at('2026-12-29T20:00:00Z'); // 01:30 on the 30th
  assert.equal(plan.nightLabel(at('2026-12-29T23:30:00Z'), late), 'This morning');
  assert.equal(plan.nightLabel(at('2026-12-30T13:00:00Z'), late), 'Tonight');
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
