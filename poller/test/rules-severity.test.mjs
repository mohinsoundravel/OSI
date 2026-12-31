import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evaluate, sachetSeverity } from '../rules.mjs';
import { classifyKinds, parseCap } from '../sources/sachet.mjs';
import { buildAlertMessages } from '../notify.mjs';

const config = JSON.parse(readFileSync(new URL('../../config/monitor.json', import.meta.url), 'utf8'));

/* The kind is derived the way the poller derives it, so wording and classification are tested together. */
const rate = (severity, event, headline = '', description = '') => {
  const a = { severity, event, headline, description };
  const kinds = classifyKinds(`${event} ${headline} ${description}`);
  return sachetSeverity(a, kinds.includes('rain') ? 'rain' : kinds.includes('thunderstorm') ? 'thunderstorm' : 'other');
};

const HAZARDS = [
  ['High Wave', 'High wave alert for Ramanathapuram coast'],
  ['Alert', 'High waves of 3.5 m expected off Kanniyakumari'],
  ['Swell Surge', 'Swell surge watch for Thoothukudi'],
  ['Alert', 'Kallakkadal likely along the south Tamil Nadu coast'],
  ['Gale Warning', 'Gale wind speed reaching 90 kmph off Nagapattinam'],
  ['Landslide', 'Landslide warning for Nilgiris district'],
  ['Alert', 'Land slips likely on Nilgiris ghat roads'],
  ['Alert', 'Mudslide risk in Kodaikanal hills']
];

test('official Severe and Extreme coastal and hill warnings keep the issuer severity', () => {
  for (const [event, headline] of HAZARDS) {
    assert.equal(rate('Severe', event, headline), 'high', headline);
    assert.equal(rate('Extreme', event, headline), 'critical', headline);
  }
});

test('hazard wording found only in the description of an unclassified alert still counts', () => {
  assert.equal(rate('Severe', 'Warning', 'Warning issued by INCOIS', 'High waves likely along the coast.'), 'high');
});

test('red alert wording is sent', () => {
  assert.equal(rate('Severe', 'Rain', 'Red alert: heavy rain likely'), 'high');
  assert.equal(rate('Extreme', 'Alert', 'Red warning for Cuddalore district'), 'high');
  assert.equal(rate('Unknown', 'Rain', 'RED ALERT for Chennai'), 'high');
});

test('plural gales, cloudburst, surge and red colour wordings are sent', () => {
  for (const headline of [
    'Gales reaching 70 kmph',
    'Cloudburst likely over Nilgiris',
    'Cloud burst likely over Valparai',
    'Cloud-bursts possible in the hills',
    'Ocean surge alert for Kanniyakumari coast',
    'Storm surge of 1 m expected off Nagapattinam',
    'Red colour warning for Cuddalore district',
    'Red color alert for Chennai'
  ]) assert.equal(rate('Severe', 'Alert', headline), 'high', headline);
  assert.equal(rate('Severe', 'Thunderstorm', 'Thunderstorm with gales likely'), 'high');
  assert.equal(rate('Moderate', 'Alert', 'Cloudburst likely over Nilgiris'), 'low');
  assert.equal(rate('Severe', 'Alert', 'Power surge expected'), 'low');
  assert.equal(rate('Severe', 'Heavy Rain', 'Heavy rain likely', 'Cloudburst possible at isolated places.'), 'low');
});

test('Moderate and Minor advisories and routine nowcasts stay low', () => {
  for (const severity of ['Moderate', 'Minor']) {
    for (const [event, headline] of HAZARDS) assert.equal(rate(severity, event, headline), 'low', `${severity} ${headline}`);
    assert.equal(rate(severity, 'Rain', 'Red alert: heavy rain likely'), 'low');
  }
  assert.equal(rate('Severe', 'Thunderstorm', 'Thunderstorm with gusty wind likely'), 'low');
  assert.equal(rate('Severe', 'Heavy Rain', 'Heavy rain likely', 'May cause landslides in hilly areas.'), 'low', 'IMD impact text in a nowcast is not a landslide warning');
  assert.equal(rate('Severe', 'Alert', 'Strong surface wind likely'), 'low');
});

test('official Severe and Extreme rough sea and strong wind warnings keep the issuer severity', () => {
  for (const [event, headline] of [
    ['Rough Sea', 'Sea condition warning for Ramanathapuram coast'],
    ['Alert', 'Very rough seas likely off Kanniyakumari'],
    ['Strong Wind Warning', 'Warning for Thoothukudi coast'],
    ['Alert', 'Strong winds of 50 kmph likely over Gulf of Mannar'],
    ['Alert', 'Squally winds likely along the Tamil Nadu coast']
  ]) {
    assert.equal(rate('Severe', event, headline), 'high', `${event}: ${headline}`);
    assert.equal(rate('Extreme', event, headline), 'critical', `${event}: ${headline}`);
    for (const severity of ['Moderate', 'Minor']) assert.equal(rate(severity, event, headline), 'low', `${severity} ${headline}`);
  }
  assert.equal(rate('Severe', 'Thunderstorm', 'Thunderstorm with strong winds likely'), 'low');
  assert.equal(rate('Severe', 'Heavy Rain', 'Heavy rain with strong winds likely'), 'low');
  assert.equal(rate('Severe', 'Thunder storm', 'Thunder storm with strong winds likely'), 'low');
  assert.equal(rate('Severe', 'Alert', 'Light to moderate rain with strong winds likely'), 'low');
  assert.equal(rate('Severe', 'Alert', 'Weather update', 'Strong winds and rough sea possible.'), 'low', 'only event and headline count');
});

/* A storm heading west at Chennai latitude, `offset` degrees north of it. */
const NOW = Date.parse('2026-11-25T00:00:00Z');
const storm = (maxWindKmh, offset = 0) => ({
  eventId: '7', name: 'TEST', alertLevel: 'Green', maxWindKmh, lat: 13.08 + offset, lng: 84, source: 'JTWC',
  track: [{ t: '2026-11-25T00:00:00Z', lat: 13.08 + offset, lng: 84 }, { t: '2026-11-26T00:00:00Z', lat: 13.08 + offset, lng: 80.4 }]
});
const cycloneConfig = { ...config, cyclones: { ...config.cyclones, places: [{ name: 'Chennai', lat: 13.08, lng: 80.4 }] } };
const track = (s) => evaluate({ config: cycloneConfig, data: { cyclones: [s] }, now: NOW }).find((a) => a.rule === 'cyclone_track');

test('cyclone severity follows intensity and distance', () => {
  assert.equal(track(storm(70)).severity, 'high');
  assert.equal(track(storm(null)).severity, 'high');
  assert.equal(track(storm(89)).severity, 'critical');
  assert.equal(track(storm(185)).severity, 'critical');
  assert.equal(track(storm(120, 2)).severity, 'high', '~220 km, severe');
  assert.equal(track(storm(70, 2)).severity, 'medium');
  assert.equal(track(storm(120, 3.2)).severity, 'medium', '~355 km stays a digest line');
});

test('a cyclone re-alerts once when it becomes severe, and not while it stays at that level', () => {
  const notified = new Set();
  const sent = [];
  for (const wind of [70, 80, 95, 130, 185, 95]) {
    const a = track(storm(wind));
    if (!notified.has(a.key)) sent.push(...buildAlertMessages([a]).map((m) => m.alerts[0].severity));
    notified.add(a.key);
  }
  assert.deepEqual(sent, ['high', 'critical']);
});

test('intensity alone does not change the key where it does not change the severity', () => {
  assert.equal(track(storm(70, 3.2)).key, track(storm(150, 3.2)).key);
});

const GENERIC = 'Rainfall warning for Tirunelveli';

test('a Severe rain or thunderstorm warning saying extremely heavy or red alert only in its description is sent', () => {
  for (const description of [
    'Extremely heavy rainfall very likely at isolated places.',
    'Red alert: intense spells very likely over the district.',
    'Red colour warning for the ghat areas.',
    'No change in the system. Red alert for Tirunelveli.',
    'No red alert for Chennai; red alert for Tirunelveli.'
  ]) {
    assert.equal(rate('Severe', 'Heavy Rain', GENERIC, description), 'high', description);
    assert.equal(rate('Severe', 'Thunderstorm', 'Thunderstorm warning', description), 'high', description);
  }
});

test('negated wording, nowcast impact text and lesser CAP severities in the description stay low', () => {
  for (const description of [
    'No red alert for this district.',
    'There is no red colour warning today.',
    'Extremely heavy rainfall is not expected.',
    'No heavy to extremely heavy rain likely.',
    'The red alert has been withdrawn.',
    'Extremely heavy rain is unlikely.',
    'Moderate rain likely. Impact: landslides, gales and water logging in low lying areas.'
  ]) assert.equal(rate('Severe', 'Heavy Rain', GENERIC, description), 'low', description);
  for (const severity of ['Moderate', 'Minor', 'Unknown']) {
    assert.equal(rate(severity, 'Heavy Rain', GENERIC, 'Red alert: extremely heavy rainfall very likely'), 'low', severity);
  }
});

test('dam releases and near-full reservoirs keep their assessed severity and are sent', () => {
  const dam = { id: 'mettur', name: 'Mettur (Stanley)', river: 'Cauvery', lat: 11.8, lng: 77.81, fullFt: 120, levelFt: 80, releaseHigh: 30000 };
  const cases = [
    [{ outflow: 61000, prevOutflow: 60000 }, 'reservoir_release', 'critical'],
    [{ outflow: 31000, prevOutflow: 30500 }, 'reservoir_release', 'high'],
    [{ outflow: 9000, prevOutflow: 2000 }, 'reservoir_release', 'medium'],
    [{ levelFt: 119.8, outflow: 100 }, 'reservoir_full', 'high'],
    [{ levelFt: 117.5, outflow: 100 }, 'reservoir_full', 'medium']
  ];
  for (const [figures, rule, severity] of cases) {
    const data = { reservoirs: { date: '2026-10-23', source: 'https://tnagriculture.in/', items: [{ ...dam, ...figures }] } };
    const [alert, ...rest] = evaluate({ config, data, now: Date.parse('2026-10-23T06:00:00Z') });
    assert.deepEqual([alert?.rule, alert?.kind, alert?.severity, rest.length], [rule, 'dam', severity, 0], `${rule} ${severity}`);
    const messages = buildAlertMessages([alert], config.notify);
    assert.equal(messages.flatMap((m) => m.alerts).length, 1, `${rule} ${severity} is sent`);
  }
});

/* Red alert: extremely heavy rain, flood risk. */
const TAMIL = 'சிவப்பு எச்சரிக்கை: மிக கனமழை, வெள்ள அபாயம்';
const sentFor = (severity, headline, event = headline) => {
  const a = parseCap(`<alert><identifier>TA</identifier><status>Actual</status><info><language>ta-IN</language>
    <event>${event}</event><severity>${severity}</severity><headline>${headline}</headline>
    <area><areaDesc>Chennai</areaDesc></area></info></alert>`);
  return buildAlertMessages(evaluate({ config, data: { sachet: { TA: a } } }), config.notify).flatMap((m) => m.alerts).map((x) => x.severity);
};

test('a Severe or Extreme warning written only in an Indian language keeps the issuer severity and is sent', () => {
  assert.deepEqual(sentFor('Severe', TAMIL), ['high']);
  assert.deepEqual(sentFor('Extreme', TAMIL), ['critical']);
  assert.deepEqual(sentFor('Severe', TAMIL, 'Heavy Rain'), ['high'], 'English event, Tamil headline');
  assert.deepEqual(sentFor('Severe', 'भारी बारिश की चेतावनी'), ['high'], 'Hindi');
  assert.deepEqual(sentFor('Severe', `IMD: ${TAMIL}, 50 kmph, 9000 cusecs`), ['high'], 'acronyms and units are not English wording');
});

test('Moderate and Unknown warnings in an Indian language, and English wording, are rated as before', () => {
  assert.deepEqual(sentFor('Moderate', TAMIL), []);
  assert.deepEqual(sentFor('Unknown', TAMIL), []);
  assert.deepEqual(sentFor('Severe', `Heavy rain likely / ${TAMIL}`), []);
  assert.deepEqual(sentFor('Severe', 'Heavy rain likely'), []);
});
