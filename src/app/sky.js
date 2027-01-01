/**
 * Your sky: satellite passes you can see with the naked eye and aircraft near you, from
 * this browser's location. The location stays in this browser (rounded to about 1 km);
 * passes are computed here, in a worker, so nothing about where you are is sent anywhere.
 */
import { appState } from './app-state.js';
import { $, DEG, DEMO, esc, haversineKm, num, store, systemNotify } from './core.js';
import { satCatalog, satDataAt, satrecFor, visualIds } from './satellites.js';
import { data } from './state.js';
import { toast } from './rules.js';
import { flyTo } from './camera.js';
import { LIST_COLLAPSED, ageWords, brightOnly, compass, compassName, groupByNight, heroPass, heroText, icsFileName, issFirstHero, lookAt, nextIssLine,
  norm360, passIcs, passKey, passWords, placeLabel, previewAt, SAMPLE_CITIES, screenAngle, shortName, turnHint } from './sky-plan.js';

const PASS_HOURS = 36;
const RECOMPUTE_MS = 3 * 3600 * 1000;
const PASS_ALERT_LEAD_MS = 5 * 60 * 1000;
const AIRCRAFT_RANGE_KM = 60;
const AIRCRAFT_OVERHEAD_EL = 40;
const AIRCRAFT_MAX_AGE_MS = 20 * 60 * 1000;
const PREVIEW_MS = 6000;
/* Always considered, even if the poller's naked-eye list is missing: ISS, Tiangong, Hubble. */
const ALWAYS_BRIGHT = new Set(['25544', '48274', '20580']);
/* Formatters are built once: toLocaleString with options builds a new one on every call. */
const WHEN = new Intl.DateTimeFormat([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
const CLOCK = new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit' });
const when = (t) => WHEN.format(t);
const clock = (t) => CLOCK.format(t);

/* ----- Location ----- */

let observer = null;
/* A sample city from a link or the intro, for a visitor who has not shared a location. Memory only:
   never stored, never sent, never used for alerts. */
let sample = null;
const here = () => sample || observer;
const settings = { passAlerts: true, aircraftAlerts: true, brightOnly: false };

/** This browser's own location, when shared; never the sample city. */
export function skyObserver() {
  return observer;
}

/** The sample city on show instead of the user's location, or null. */
export function skySample() {
  return sample;
}

/** Shows the sky over an allow-listed sample city until the user shares a location. */
export function useSample(city) {
  sample = { id: city.id, name: city.name, lat: city.lat, lng: city.lng };
  newPlace();
}

/** Drops what was computed for the previous place, so a late worker answer for it is ignored. */
function newPlace() {
  stopPreview();
  passes = [];
  passesAt = 0;
  tracks.clear();
  selectedKey = null;
  requestId++;
  computing = false;
  requestPasses(true);
  renderSky();
  appState.briefDirty = true;
}

function saveObserver() {
  store.set('observer', observer);
}

export function locateMe() {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) {
      reject(new Error('This browser cannot share its location.'));
      return;
    }
    navigator.geolocation.getCurrentPosition((p) => {
      /* Rounded to 0.01 deg (about 1 km): enough for pass times, less precise than a home address. */
      observer = {
        lat: Math.round(p.coords.latitude * 100) / 100,
        lng: Math.round(p.coords.longitude * 100) / 100,
        accuracyKm: Math.max(1, Math.round((p.coords.accuracy || 1000) / 1000)),
        at: Date.now()
      };
      saveObserver();
      sample = null;
      newPlace();
      resolve(observer);
    }, (err) => {
      reject(new Error(err.code === 1 ? 'Location permission was denied. Allow it for this site in the browser settings.' : 'Location unavailable right now.'));
    }, { enableHighAccuracy: false, timeout: 20000, maximumAge: 10 * 60 * 1000 });
  });
}

function forgetLocation() {
  stopCompass('');
  observer = null;
  store.set('observer', null);
  newPlace();
}

/* ----- Visible passes (pass-worker.js) ----- */

let passes = [];
let passesAt = 0;
let passWorker = null;
let requestId = 0;
let computing = false;
let catalogSize = 0;

function brightSatellites() {
  return satCatalog.filter((s) => ALWAYS_BRIGHT.has(s.noradId) || visualIds.has(s.noradId))
    .slice(0, 400).map((s) => ({ id: s.noradId, name: s.name, l1: s.l1, l2: s.l2 }));
}

function requestPasses(force = false) {
  if (!here() || DEMO || !satCatalog.length || typeof Worker === 'undefined') return;
  if (computing || (!force && Date.now() - passesAt < RECOMPUTE_MS && catalogSize === satCatalog.length)) return;
  if (!passWorker) {
    passWorker = new Worker('src/pass-worker.js');
    passWorker.onmessage = (e) => {
      const m = e.data;
      if (m.type !== 'passes' || m.requestId !== requestId) return;
      computing = false;
      passes = m.passes;
      passesAt = Date.now();
      tracks.clear();
      renderSky();
      appState.briefDirty = true;
    };
    passWorker.onerror = () => { computing = false; };
  }
  computing = true;
  catalogSize = satCatalog.length;
  requestId++;
  passWorker.postMessage({ type: 'passes', requestId, observer: { lat: here().lat, lng: here().lng }, start: Date.now() - 10 * 60 * 1000, hours: PASS_HOURS, sats: brightSatellites() });
}

export function upcomingPasses() {
  const now = Date.now();
  return passes.filter((p) => p.end > now);
}

/** "Appears in the NW, low (10°) → climbs to 62° in the SW → sets in the SE", as in the Sky tab. */
export function passPath(p) {
  return passWords(p);
}

/* ----- Aircraft near you (poller snapshot, projected along track) ----- */

/** Azimuth, elevation angle and distance of an aircraft from the observer (curvature included). */
function aircraftLook(it) {
  const observer = here();
  const d = haversineKm(observer.lat, observer.lng, it.lat, it.lng);
  const hKm = (it.baroAltM || 0) / 1000 - (d * d) / (2 * 6371);
  const el = Math.atan2(hKm, Math.max(d, 0.05)) / DEG;
  const y = Math.sin((it.lng - observer.lng) * DEG) * Math.cos(it.lat * DEG);
  const x = Math.cos(observer.lat * DEG) * Math.sin(it.lat * DEG) - Math.sin(observer.lat * DEG) * Math.cos(it.lat * DEG) * Math.cos((it.lng - observer.lng) * DEG);
  const az = ((Math.atan2(y, x) / DEG) + 360) % 360;
  return { d, el, az };
}

function aircraftNearMe() {
  const observer = here();
  if (!observer) return [];
  return (data.flights || [])
    .filter((it) => !it.onGround && Number.isFinite(it.baroAltM) && it.baroAltM > 300 && Math.abs(it.lat - observer.lat) < 1 && Math.abs(it.lng - observer.lng) < 1)
    .map((it) => ({ it, ...aircraftLook(it), ageMs: Date.now() - (it.reportedAt || 0) }))
    .filter((a) => a.d <= AIRCRAFT_RANGE_KM && a.el >= 5)
    .sort((a, b) => b.el - a.el);
}

/* ----- Bright satellites above the horizon right now (for the sky chart) ----- */

/** Low-precision solar direction (ECI unit vector), the same model as pass-worker.js. */
function sunEci(date) {
  const d = date.getTime() / 86400000 + 2440587.5 - 2451545.0;
  const g = (357.529 + 0.98560028 * d) * DEG;
  const L = (280.459 + 0.98564736 * d + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * DEG;
  const e = (23.439 - 0.00000036 * d) * DEG;
  return { x: Math.cos(L), y: Math.cos(e) * Math.sin(L), z: Math.sin(e) * Math.sin(L) };
}

function sunlit(r, s) {
  const dot = r.x * s.x + r.y * s.y + r.z * s.z;
  return dot > 0 || Math.hypot(r.x - dot * s.x, r.y - dot * s.y, r.z - dot * s.z) > 6378.137;
}

/* The bright subset of the catalog, kept until the catalog or the naked-eye list changes,
   so a tick does not walk thousands of satellites to find about 150. */
let brightCache = { cat: null, n: -1, v: -1, list: [] };
function brightRecs() {
  if (brightCache.cat !== satCatalog || brightCache.n !== satCatalog.length || brightCache.v !== visualIds.size) {
    const list = [];
    for (const s of satCatalog) {
      if (!ALWAYS_BRIGHT.has(s.noradId) && !visualIds.has(s.noradId)) continue;
      const rec = satrecFor(s);
      if (rec) list.push({ s, rec });
    }
    brightCache = { cat: satCatalog, n: satCatalog.length, v: visualIds.size, list };
  }
  return brightCache.list;
}

function satellitesUpNow() {
  const observer = here();
  if (!observer || typeof satellite === 'undefined') return [];
  const now = new Date();
  const gmst = satellite.gstime(now);
  const obs = { latitude: observer.lat * DEG, longitude: observer.lng * DEG, height: 0 };
  const sun = sunEci(now);
  const sunEl = satellite.ecfToLookAngles(obs, satellite.eciToEcf({ x: sun.x * 1.496e8, y: sun.y * 1.496e8, z: sun.z * 1.496e8 }, gmst)).elevation / DEG;
  const out = [];
  for (const { s, rec } of brightRecs()) {
    let pv;
    try { pv = satellite.propagate(rec, now); } catch { continue; }
    if (!pv || !pv.position || !Number.isFinite(pv.position.x)) continue;
    const la = satellite.ecfToLookAngles(obs, satellite.eciToEcf(pv.position, gmst));
    if (la.elevation > 0) {
      out.push({ id: s.noradId, name: s.name, az: la.azimuth / DEG, el: la.elevation / DEG, visible: sunEl <= -6 && sunlit(pv.position, sun) && la.elevation / DEG >= 10 });
    }
  }
  return out;
}

/* Sky positions along a pass every 10 s, computed once per pass (the old tab re-ran this every 5 s). */
const tracks = new Map();
function trackFor(p) {
  const key = passKey(p);
  if (tracks.has(key)) return tracks.get(key);
  const pts = passTrack(p);
  if (tracks.size >= 8) tracks.delete(tracks.keys().next().value);
  tracks.set(key, pts);
  return pts;
}

function passTrack(p) {
  const s = satCatalog.find((x) => x.noradId === p.id);
  const rec = s && typeof satellite !== 'undefined' && satrecFor(s);
  if (!rec) return [];
  const observer = here();
  const obs = { latitude: observer.lat * DEG, longitude: observer.lng * DEG, height: 0 };
  const pts = [];
  const at = (t) => {
    const d = new Date(t);
    let pv;
    try { pv = satellite.propagate(rec, d); } catch { return; }
    if (!pv || !pv.position) return;
    const la = satellite.ecfToLookAngles(obs, satellite.eciToEcf(pv.position, satellite.gstime(d)));
    pts.push({ t, az: la.azimuth / DEG, el: la.elevation / DEG });
  };
  for (let t = p.start; t < p.end; t += 10000) at(t);
  at(p.end);
  return pts;
}

/* ----- Alerts ----- */

const alerted = new Map();

function skyNotify(title, body) {
  toast({ severity: 'medium', title: `${title}: ${body}` });
  if (appState.notifyEnabled) systemNotify(title, body, `sky-${title}`);
}

function checkAlerts() {
  if (!observer || sample || document.visibilityState === 'hidden' && !appState.notifyEnabled) return;
  const now = Date.now();
  for (const [k, t] of alerted) if (now - t > 3 * 3600 * 1000) alerted.delete(k);
  if (settings.passAlerts) {
    for (const p of upcomingPasses()) {
      const key = `pass:${p.id}:${p.start}`;
      if (alerted.has(key) || p.start - now > PASS_ALERT_LEAD_MS || p.start < now - 60000) continue;
      alerted.set(key, now);
      const mins = Math.max(0, Math.round((p.start - now) / 60000));
      skyNotify(`${p.name.replace(/\s*\(.*\)/, '')} ${mins ? `in ${mins} min` : 'now'}`,
        `look ${compass(p.startAz)}; highest ${p.maxEl} deg ${compass(p.maxAz)} at ${clock(p.maxT)}${Number.isFinite(p.mag) ? `, magnitude ${p.mag}` : ''}`);
    }
  }
  if (settings.aircraftAlerts) {
    for (const a of aircraftNearMe()) {
      if (a.el < AIRCRAFT_OVERHEAD_EL || a.ageMs > AIRCRAFT_MAX_AGE_MS) continue;
      const key = `air:${a.it.id}`;
      if (alerted.has(key) && now - alerted.get(key) < 30 * 60 * 1000) continue;
      alerted.set(key, now);
      skyNotify(`Aircraft near overhead (estimate)`,
        `${a.it.callsign}, ${num(a.it.baroAltM, 0)} m, look ${compass(a.az)} ${Math.round(a.el)} deg up`);
    }
  }
}


/* ----- Sky tab ----- */

/* The tab is built once (renderSky) and then only its live parts change (tickSky), so a
   focused row, the scroll position and an open "Show all" survive the 5 s updates. */
let selectedKey = null;
let showAll = false;
let listSig = '';
let heroSig = '';
let view = { list: [], total: 0, byMag: 0, byEl: 0 };
/* Set by the intro's "See the ISS" button: the hero and the marked row are the ISS's pass. Other
   visitors keep plain time order. Memory only, for this page. */
let issFirst = false;

/** Leads the Sky tab with the ISS's next visible pass (or says it has none) for the rest of this visit. */
export function leadWithIss() {
  issFirst = true;
  selectedKey = null;
  renderSky();
}

/** The pass the hero line is about, and the plain note shown above it when the ISS has none. */
function hero(list, now) {
  return issFirst ? issFirstHero(list, now, PASS_HOURS, settings.brightOnly) : { pass: heroPass(list, now), note: '' };
}

/* Compass heading from "Point my phone": kept in memory only, like the location. */
const compassState = { on: false, heading: null, msg: '', event: '', timer: 0, frame: 0 };

function passView() {
  const up = upcomingPasses();
  if (!settings.brightOnly) return { list: up, total: up.length, byMag: 0, byEl: 0 };
  const r = brightOnly(up);
  return { list: r.kept, total: up.length, byMag: r.byMag, byEl: r.byEl };
}

const viewSig = (v) => `${settings.brightOnly}|${showAll}|${computing}|${satCatalog.length > 0}|${v.total}|${v.list.map(passKey).join(',')}`;

function selectedPass() {
  const now = Date.now();
  return view.list.find((p) => passKey(p) === selectedKey) || hero(view.list, now).pass || null;
}

const isLive = (p, now) => p.start <= now && p.end > now;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 'es'}`;

/** Re-focuses the element that had focus before a rebuild (same data attribute), and keeps the scroll. */
function keepFocus(host, rebuild) {
  const tab = $('tab-sky');
  const top = tab.scrollTop;
  const a = document.activeElement;
  const attr = a && host.contains(a) && ['data-pass', 'data-ics', 'data-sky', 'data-sky-set'].find((k) => a.hasAttribute(k));
  const sel = attr ? `[${attr}="${CSS.escape(a.getAttribute(attr))}"]` : null;
  rebuild();
  if (sel) host.querySelector(sel)?.focus({ preventScroll: true });
  tab.scrollTop = top;
}

function skyChart(track, sats, planes, sel, now) {
  const R = 100;
  const C = R + 28;
  const rot = compassState.on && compassState.heading !== null ? compassState.heading : 0;
  const pt = (az, el) => {
    const r = ((90 - Math.max(0, el)) / 90) * R;
    return [C + r * Math.sin((az - rot) * DEG), C - r * Math.cos((az - rot) * DEG)].map((v) => Math.round(v * 10) / 10);
  };
  const rings = [0, 30, 60].map((el) => `<circle cx="${C}" cy="${C}" r="${((90 - el) / 90) * R}" class="sky-ring"/>`).join('');
  const labels = [['N', 0], ['E', 90], ['S', 180], ['W', 270]].map(([l, az]) => {
    const [x, y] = pt(az, -8);
    return `<text x="${x}" y="${y}" class="sky-label${l === 'N' ? ' north' : ''}">${l}</text>`;
  }).join('');
  const axes = [0, 90].map((az) => { const [x1, y1] = pt(az, 0); const [x2, y2] = pt(az + 180, 0); return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" class="sky-ring"/>`; }).join('');
  let pass = '';
  if (track.length > 1) {
    const pts = track.map((p) => pt(p.az, p.el));
    const first = pts[0];
    const top = track.reduce((a, b) => (b.el > a.el ? b : a));
    const m = pt(top.az, top.el);
    const showMax = Math.hypot(m[0] - first[0], m[1] - first[1]) > 12;
    const live = sel && isLive(sel, now) ? lookAt(track, now) : null;
    const lp = live && pt(live.az, live.el);
    /* Labels go where they collide least with each other, the arrow, the dots and the chart edge. */
    const bounds = { w: 2 * C, h: 2 * C };
    const dot = (x, y, r) => ({ x: x - r, y: y - r, w: 2 * r, h: 2 * r });
    const appearsText = `Appears here${Math.round(track[0].el) > 15 ? ` (${Math.round(track[0].el)}° up)` : ''}`;
    const marks = [dot(first[0], first[1], 6), ...(showMax ? [dot(m[0], m[1], 6)] : [])];
    const a = placeLabel(first[0], first[1], appearsText, 9, { bounds, avoid: marks.slice(1), points: pts, away: [C, C], gap: 8 });
    const maxText = `${Math.round(top.el)}°`;
    const b = showMax ? placeLabel(m[0], m[1], maxText, 9, { bounds, avoid: [a.box, marks[0]], points: pts, away: [C, C], gap: 8 }) : null;
    /* The preview's label keeps off these, wherever the dot is. */
    chartLabels = { bounds, avoid: [a.box, ...(b ? [b.box] : []), ...marks], points: pts, away: [C, C] };
    pass = `<polyline class="sky-pass" marker-end="url(#skyArrow)" points="${pts.map((q) => q.join(',')).join(' ')}"/>
      <circle class="sky-start" cx="${first[0]}" cy="${first[1]}" r="5"/>
      ${showMax ? `<circle class="sky-max" cx="${m[0]}" cy="${m[1]}" r="5"/>` : ''}
      ${lp ? `<circle class="sky-now" cx="${lp[0]}" cy="${lp[1]}" r="5"/>` : ''}
      <text class="sky-appears" x="${a.x}" y="${a.y}" text-anchor="${a.anchor}">${appearsText}</text>
      ${b ? `<text class="sky-max-label" x="${b.x}" y="${b.y}" text-anchor="${b.anchor}">${maxText}</text>` : ''}`;
  }
  const dots = sats.map((s) => {
    const [x, y] = pt(s.az, s.el);
    return `<g class="sky-sat${s.visible ? ' lit' : ''}"><circle cx="${x}" cy="${y}" r="3"/><text x="${x + 5}" y="${y + 3}">${esc(shortName(s.name).slice(0, 14))}</text></g>`;
  }).join('');
  const air = planes.map((a) => {
    const [x, y] = pt(a.az, a.el);
    return `<g class="sky-air"><rect x="${x - 3}" y="${y - 3}" width="6" height="6" transform="rotate(45 ${x} ${y})"/><text x="${x + 6}" y="${y + 3}">${esc(a.it.callsign)}</text></g>`;
  }).join('');
  chartPt = pt;
  if (track.length < 2) chartLabels = null;
  const prev = sel && preview.key === passKey(sel) && track.length > 1 ? previewAt(track, previewFraction()) : null;
  const pm = prev && previewSpot(prev);
  const previewMark = pm ? `<g class="sky-preview"><circle r="5.5" cx="${pm.x}" cy="${pm.y}"/><text x="${pm.label.x}" y="${pm.label.y}" text-anchor="${pm.label.anchor}">preview</text></g>` : '';
  const facing = rot ? `<path class="sky-facing" d="M${C - 6},4 L${C + 6},4 L${C},13 z"/><text class="sky-facing-label" x="${C + 10}" y="11">phone points here</text>` : '';
  const what = sel ? `${shortName(sel.name)}: ${passWords(sel)}` : 'No pass selected';
  return `<svg class="sky-chart" viewBox="0 0 ${2 * C} ${2 * C}" role="img" aria-label="Sky chart, ${rot ? `turned to the way the phone points (${compass(rot)})` : 'north up'}, centre straight overhead. ${esc(what)}">
    <defs><marker id="skyArrow" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="3.6" markerHeight="3.6" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="#ffd60a"/></marker></defs>
    ${rings}${axes}${labels}${dots}${air}${pass}${previewMark}${facing}</svg>`;
}

/* The pass's own rise, top and end when the catalog cannot give a track that starts where the
   worker said (missing elements, or elements replaced since the passes were computed). */
function chartTrack(p) {
  const t = trackFor(p);
  if (t.length > 1 && Math.abs(t[0].el - p.startEl) < 3 && Math.abs(((t[0].az - p.startAz + 540) % 360) - 180) < 5) return t;
  return [{ t: p.start, az: p.startAz, el: p.startEl }, { t: p.maxT, az: p.maxAz, el: p.maxEl }, { t: p.end, az: p.endAz, el: p.endEl }];
}

function drawChart(sats, planes) {
  const box = $('skyChart');
  if (!box) return;
  const now = Date.now();
  const sel = selectedPass();
  /* A preview belongs to one pass: when the selection moves on (a tap, Bright only, the pass ending), it ends. */
  if (preview.key && (!sel || passKey(sel) !== preview.key)) stopPreview(false);
  if (sats) drawChart.sats = sats;
  if (planes) drawChart.planes = planes;
  box.innerHTML = skyChart(sel ? chartTrack(sel) : [], drawChart.sats || [], drawChart.planes || [], sel, now);
  const legend = $('skyLegend');
  const text = `${sel ? `Arrow: ${shortName(sel.name)} at ${when(sel.start)}, from where it appears (dot) to where it leaves; ring at its highest point. ` : ''}${preview.key ? 'Green dot: a sped-up preview of the pass, not where it is now. ' : ''}White dots: bright satellites visible now; grey: up but in Earth's shadow, in daylight or too low. Diamonds: aircraft. Centre is straight overhead.`;
  if (legend && legend.textContent !== text) legend.textContent = text;
  updateTurn(sel, now);
  syncPreviewButton();
}

/* ----- Preview: a dot flown along the selected pass in about 6 s; static with reduced motion ----- */

let chartPt = null;
let chartLabels = null;
const preview = { key: null, t0: 0, raf: 0, still: false };
const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/* With reduced motion the dot waits at the pass's highest point. */
function previewFraction() {
  if (!preview.still) return Math.min(1, (performance.now() - preview.t0) / PREVIEW_MS);
  const sel = selectedPass();
  return sel ? Math.min(1, Math.max(0, (sel.maxT - sel.start) / Math.max(1, sel.end - sel.start))) : 0.5;
}

/** The preview dot's chart position and a label spot clear of "Appears here" and the top label. */
function previewSpot(look) {
  if (!chartPt || !chartLabels) return null;
  const [x, y] = chartPt(look.az, look.el);
  return { x, y, label: placeLabel(x, y, 'preview', 9, { ...chartLabels, gap: 9 }) };
}

function previewFrame() {
  preview.raf = 0;
  const sel = selectedPass();
  if (!preview.key || !sel || passKey(sel) !== preview.key || !skyShown()) { stopPreview(); return; }
  const f = previewFraction();
  if (f >= 1) { stopPreview(); return; }
  const mark = document.querySelector('#skyChart .sky-preview');
  const p = previewAt(chartTrack(sel), f);
  const spot = mark && p && previewSpot(p);
  if (spot) {
    const [dot, label] = mark.children;
    dot.setAttribute('cx', spot.x);
    dot.setAttribute('cy', spot.y);
    label.setAttribute('x', spot.label.x);
    label.setAttribute('y', spot.label.y);
    label.setAttribute('text-anchor', spot.label.anchor);
  }
  preview.raf = requestAnimationFrame(previewFrame);
}

function startPreview() {
  const sel = selectedPass();
  if (!sel) return;
  stopPreview(false);
  preview.key = passKey(sel);
  preview.still = reducedMotion();
  preview.t0 = performance.now();
  if (!preview.still) preview.raf = requestAnimationFrame(previewFrame);
  drawChart();
  syncPreviewButton();
}

function stopPreview(redraw = true) {
  if (preview.raf) cancelAnimationFrame(preview.raf);
  const was = preview.key;
  Object.assign(preview, { key: null, raf: 0, still: false });
  if (redraw && was) drawChart();
  syncPreviewButton();
}

function syncPreviewButton() {
  const btn = document.querySelector('#tab-sky [data-sky=preview]');
  if (!btn) return;
  const on = !!preview.key;
  btn.setAttribute('aria-pressed', String(on));
  btn.textContent = on ? 'Stop preview' : 'Preview';
  btn.disabled = !selectedPass();
}

function updateTurn(sel, now) {
  const box = $('skyTurn');
  if (!box) return;
  let text = compassState.msg;
  if (compassState.on && compassState.heading !== null && sel) {
    const live = isLive(sel, now) ? lookAt(chartTrack(sel), now) : null;
    const az = live ? live.az : sel.startAz;
    const h = turnHint(az, compassState.heading);
    text = `${h.text} to face ${live ? `${shortName(sel.name)} now (${Math.round(live.el)}° up)` : `where ${shortName(sel.name)} appears`}, ${compassName(az)}. Facing ${compass(compassState.heading)}.`;
  }
  if (box.textContent !== text) box.textContent = text;
  const btn = document.querySelector('#tab-sky [data-sky=compass]');
  if (btn) {
    btn.setAttribute('aria-pressed', String(compassState.on));
    btn.textContent = compassState.on ? 'Stop pointing' : 'Point my phone';
  }
}

function heroHtml() {
  return `<section class="sky-hero" aria-labelledby="skyHeroLead">
      <div class="sky-iss" id="skyIss"></div>
      <div class="sky-kicker" id="skyKicker"></div>
      <div class="sky-lead" id="skyHeroLead"></div>
      <div class="sky-path" id="skyHeroPath"></div>
      <div class="sky-actions" id="skyHeroActions"></div>
    </section>`;
}

/** Countdown and "Now" line; text only changes, so it is cheap to run every second. */
function updateHero(now = Date.now()) {
  const kicker = $('skyKicker');
  if (!kicker) return;
  const { pass: p, note } = hero(view.list, now);
  const set = (id, t) => { const n = $(id); if (n && n.textContent !== t) n.textContent = t; };
  const actions = $('skyHeroActions');
  set('skyIss', note);
  if (!p) {
    set('skyKicker', 'Next visible pass');
    set('skyHeroLead', computing ? 'Computing passes…' : !satCatalog.length ? 'Waiting for satellite data…' : `No ${settings.brightOnly ? 'bright ' : ''}naked-eye passes in the next ${PASS_HOURS} h`);
    set('skyHeroPath', 'Most passes happen within two hours after sunset or before sunrise.');
    if (actions.dataset.key !== '') { actions.dataset.key = ''; actions.innerHTML = ''; }
    heroSig = '';
    return;
  }
  const live = isLive(p, now);
  const h = heroText(p, now, live ? lookAt(chartTrack(p), now) : null);
  set('skyKicker', live ? 'Pass in progress' : `Next ${issFirst && !note ? 'ISS' : 'visible'} pass · ${when(p.start)}`);
  set('skyHeroLead', h.lead);
  set('skyHeroPath', `${h.path}.${Number.isFinite(p.mag) ? ` Magnitude ${p.mag}.` : ''}`);
  $('skyHeroLead').closest('.sky-hero').classList.toggle('live', live);
  const key = passKey(p);
  if (actions.dataset.key !== key) {
    actions.dataset.key = key;
    actions.innerHTML = `<button class="btn" type="button" data-ics="${esc(key)}">Add to calendar</button>`;
  }
  /* One polite announcement when a pass starts, never the ticking countdown. */
  const sig = `${key}|${live}`;
  if (heroSig && sig !== heroSig && live) {
    const say = $('skyAnnounce');
    if (say) say.textContent = h.lead;
  }
  heroSig = sig;
}

function rowHtml(p, sel, now) {
  const key = passKey(p);
  const name = shortName(p.name);
  const on = sel && passKey(sel) === key;
  const live = isLive(p, now);
  return `<div class="sky-pass-item${live ? ' live' : ''}" data-row="${esc(key)}">
      <button class="sky-pass-row${on ? ' on' : ''}" type="button" data-pass="${esc(key)}" aria-pressed="${on}">
        <span class="sky-when">${esc(clock(p.start))}<small>${Math.max(1, Math.round(p.durationS / 60))} min</small></span>
        <span class="sky-what"><span class="sky-name">${esc(name)}${Number.isFinite(p.mag) ? ` <small>mag ${p.mag}</small>` : ''}<em class="sky-live-badge"${live ? '' : ' hidden'}>Now</em></span><small class="sky-dir">${esc(passWords(p))}</small></span>
      </button>
      <button class="sky-ics" type="button" data-ics="${esc(key)}" aria-label="Add ${esc(name)} at ${esc(when(p.start))} to calendar" title="Add to calendar (.ics file)">
        <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="3" width="12" height="11" rx="2"/><path d="M2 6.5h12M5.5 1.5v3M10.5 1.5v3M8 8.5v4M6 10.5h4"/></svg>
      </button>
    </div>`;
}

function renderPassList() {
  const host = $('skyPasses');
  if (!host) return;
  const now = Date.now();
  const sel = selectedPass();
  let shown = showAll ? view.list : view.list.slice(0, LIST_COLLAPSED);
  /* The marked pass (the ISS after the intro button) stays in the list even when it is past the first rows. */
  if (sel && !shown.includes(sel)) shown = [...shown, sel];
  const status = computing ? 'Computing passes…' : !satCatalog.length ? 'Waiting for satellite data…'
    : `${plural(view.total, 'visible pass')} in the next ${PASS_HOURS} h${settings.brightOnly ? `, ${view.list.length} bright` : ''}`;
  const rule = settings.brightOnly
    ? `<div class="note sky-rule">Bright only: magnitude 1.5 or brighter where there is an estimate (${view.byMag}), otherwise at least 40° up (${view.byEl} with no magnitude estimate).</div>` : '';
  const totals = new Map(groupByNight(view.list, now).map((g) => [g.label, g.passes.length]));
  const groups = groupByNight(shown, now).map((g) => `
      <h3 class="sky-group">${esc(g.label)} <small>${g.passes.length < totals.get(g.label) ? `${g.passes.length} of ${totals.get(g.label)} passes` : plural(g.passes.length, 'pass')}</small></h3>
      ${g.passes.map((p) => rowHtml(p, sel, now)).join('')}`).join('');
  const more = view.list.length > LIST_COLLAPSED
    ? `<button class="btn sky-more" type="button" data-sky="all" aria-expanded="${showAll}">${showAll ? 'Show fewer' : `Show all ${view.list.length}`}</button>` : '';
  keepFocus(host, () => {
    host.innerHTML = `
      <div class="sky-list-head"><h2 class="sky-title" id="skyStatus">${esc(status)}</h2>
        <label class="sky-toggle"><input type="checkbox" data-sky-set="brightOnly"${settings.brightOnly ? ' checked' : ''}> Bright only</label></div>
      ${rule}
      ${groups || `<div class="note">No ${settings.brightOnly ? 'bright ' : ''}naked-eye passes in this window. Most passes happen within two hours after sunset or before sunrise.</div>`}
      ${more}`;
  });
  listSig = viewSig(view);
}

/* Moves the "Now" mark and the selection without rebuilding rows. */
function updateRows(now) {
  const sel = selectedPass();
  const selKey = sel && passKey(sel);
  for (const item of document.querySelectorAll('#skyPasses .sky-pass-item')) {
    const p = view.list.find((x) => passKey(x) === item.dataset.row);
    const live = !!p && isLive(p, now);
    if (item.classList.contains('live') !== live) {
      item.classList.toggle('live', live);
      item.querySelector('.sky-live-badge').hidden = !live;
    }
    const btn = item.querySelector('.sky-pass-row');
    const on = item.dataset.row === selKey;
    if (btn.classList.contains('on') !== on) {
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', String(on));
    }
  }
}

function renderAircraft(planes) {
  const host = $('skyAir');
  if (!host) return;
  const html = planes.slice(0, 8).map((a) => `
      <div class="sky-air-row"><span>${esc(a.it.callsign)}</span><span>${num(a.it.baroAltM, 0)} m · ${num(a.d, 0)} km ${compass(a.az)} · ${Math.round(a.el)}° up</span>
        <small>${a.it.regional ? 'regional feed' : 'global snapshot'}, position ${Math.round(a.ageMs / 60000)} min old, projected along its track</small></div>`).join('')
    || '<div class="note">None in the latest data. Coverage depends on volunteer ADS-B receivers and is thin away from airports.</div>';
  if (host.dataset.html !== html) {
    host.dataset.html = html;
    host.innerHTML = html;
  }
}

/** How old the satellite data is and, when the hero line is about another satellite, the next ISS pass. */
function updateMeta(now) {
  const box = $('skyMeta');
  if (!box) return;
  const age = satDataAt ? `Satellite data from ${ageWords(now - satDataAt)}.` : '';
  /* After the ISS button the hero already speaks for the ISS. */
  const iss = computing || issFirst ? null : nextIssLine(view.list, now, when);
  const text = [age, iss && `${iss}.`].filter(Boolean).join(' ');
  if (box.textContent !== text) box.textContent = text;
}

export function renderSky() {
  const el = $('tab-sky');
  if (!el) return;
  if (DEMO) {
    el.innerHTML = '<div class="note">Sky predictions use real satellites; switch to live data to use them.</div>';
    return;
  }
  if (!here()) {
    el.innerHTML = `
      <div class="sky-card">
        <div class="sky-title">Satellites and aircraft above you</div>
        <div class="note">Uses this device's location to list satellite passes you can see with the naked eye in the next ${PASS_HOURS} hours, which direction each one appears from, and aircraft near you, with an alert 5 minutes before each pass. The location is rounded to about 1 km and stays in this browser; it is never sent anywhere.</div>
        <div class="sky-row"><button class="btn on" type="button" data-sky="locate">Use my location</button>
          <button class="btn" type="button" data-sky="sample">Try a sample: Chennai</button></div>
        <div class="sky-err" id="skyErr"></div>
      </div>`;
    return;
  }
  view = passView();
  const place = sample ? esc(sample.name) : 'you';
  const settingsCard = sample
    ? `<div class="sky-card sky-settings"><div class="note">This is a sample sky over ${place}. Use my location shows your own; it is rounded to about 1 km and stays in this browser. Pass alerts work only for your own location.</div></div>`
    : `<div class="sky-card sky-settings">
      <div class="sky-row"><span>Your location ${num(observer.lat, 2)}, ${num(observer.lng, 2)} (about ${observer.accuracyKm} km)</span>
        <span><button class="btn" type="button" data-sky="locate">Update</button> <button class="btn" type="button" data-sky="forget">Forget</button></span></div>
      <label class="sky-toggle"><input type="checkbox" data-sky-set="passAlerts"${settings.passAlerts ? ' checked' : ''}> Alert 5 minutes before a visible pass</label>
      <label class="sky-toggle"><input type="checkbox" data-sky-set="aircraftAlerts"${settings.aircraftAlerts ? ' checked' : ''}> Alert when an aircraft is about overhead</label>
      <div class="note">For alerts with the page in the background, turn on Notify in the feed.</div>
    </div>`;
  keepFocus(el, () => {
    el.innerHTML = `
    ${sample ? `<div class="sky-sample" id="skySample"><span>Sample: <b>${place}</b> — </span><button class="btn on" type="button" data-sky="locate">Use my location</button><div class="sky-err" id="skyErr"></div></div>` : ''}
    ${heroHtml()}
    <div class="note sky-meta" id="skyMeta"></div>
    <div class="sky-dial">
      <div class="sky-compass"><button class="btn" type="button" data-sky="compass" aria-pressed="false">Point my phone</button><button class="btn" type="button" data-sky="preview" aria-pressed="false">Preview</button><span class="sky-turn" id="skyTurn"></span></div>
      <div id="skyChart"></div>
      <div class="note sky-legend" id="skyLegend"></div>
    </div>
    <div id="skyPasses"></div>
    <h2 class="sky-title">Aircraft near ${place} (within ${AIRCRAFT_RANGE_KM} km)</h2>
    <div id="skyAir"></div>
    ${settingsCard}
    <div class="note">Passes: ISS, Tiangong, Hubble and CelesTrak's list of naked-eye satellites, at least 10° up, in sunlight while your sky is dark. Directions are compass points from where you stand (N is north). Aircraft positions are up to 15 to 30 minutes old and projected forward, so treat them as a heads-up and look for the lights.</div>
    <div class="sky-sr" id="skyAnnounce" aria-live="polite"></div>`;
  });
  heroSig = '';
  renderPassList();
  tickSky();
}

/** The 5 s update: countdown, "Now" marks, satellites up now and aircraft. No row is rebuilt unless the list changed. */
function tickSky() {
  if (!here() || DEMO || !$('skyPasses')) { renderSky(); return; }
  const now = Date.now();
  view = passView();
  if (viewSig(view) !== listSig) renderPassList();
  updateHero(now);
  updateMeta(now);
  updateRows(now);
  const planes = aircraftNearMe();
  drawChart(satellitesUpNow(), planes);
  renderAircraft(planes);
}

const skyShown = () => document.visibilityState === 'visible' && $('tab-sky').classList.contains('active');

/* ----- "Point my phone": rotate the chart to the compass heading (stays in this browser) ----- */

function onOrientation(e) {
  if (!skyShown()) { stopCompass(''); return; }
  let h = null;
  if (Number.isFinite(e.webkitCompassHeading)) h = e.webkitCompassHeading;
  else if ((e.absolute || e.type === 'deviceorientationabsolute') && Number.isFinite(e.alpha)) h = 360 - e.alpha;
  if (h === null) return;
  compassState.heading = norm360(h + screenAngle(screen, window));
  if (compassState.msg) compassState.msg = '';
  if (!compassState.frame) {
    compassState.frame = setTimeout(() => { compassState.frame = 0; drawChart(); }, 120);
  }
}

function stopCompass(msg) {
  if (compassState.event) window.removeEventListener(compassState.event, onOrientation);
  clearTimeout(compassState.timer);
  clearTimeout(compassState.frame);
  Object.assign(compassState, { on: false, heading: null, msg, event: '', timer: 0, frame: 0 });
  drawChart();
}

async function startCompass() {
  if (typeof DeviceOrientationEvent === 'undefined') {
    stopCompass('This browser gives no compass reading, so the chart stays north-up.');
    return;
  }
  /* iOS asks for permission, and only from a tap. */
  if (typeof DeviceOrientationEvent.requestPermission === 'function') {
    let answer = 'denied';
    try { answer = await DeviceOrientationEvent.requestPermission(); } catch { /* treated as denied */ }
    if (answer !== 'granted') {
      stopCompass('Compass access was not allowed, so the chart stays north-up.');
      return;
    }
  }
  compassState.event = 'ondeviceorientationabsolute' in window ? 'deviceorientationabsolute' : 'deviceorientation';
  Object.assign(compassState, { on: true, heading: null, msg: 'Hold the phone flat, top edge pointing ahead…' });
  window.addEventListener(compassState.event, onOrientation);
  compassState.timer = setTimeout(() => {
    if (compassState.on && compassState.heading === null) stopCompass('No compass reading from this device, so the chart stays north-up.');
  }, 4000);
  drawChart();
}

function downloadIcs(p) {
  const url = URL.createObjectURL(new Blob([passIcs(p)], { type: 'text/calendar;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = icsFileName(p);
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/** Runs this module's start-up code; index.js calls every module's init in order. */
export function init() {
  const saved = store.get('observer', null);
  if (saved && Number.isFinite(saved.lat) && Number.isFinite(saved.lng)) observer = saved;
  Object.assign(settings, store.get('skySettings', {}));
  $('tab-sky').addEventListener('click', (e) => {
    const action = e.target.closest('[data-sky]')?.dataset.sky;
    if (action === 'locate') {
      locateMe().catch((err) => {
        const box = $('skyErr');
        if (box) box.textContent = err.message;
        else toast({ severity: 'medium', title: err.message });
      });
      return;
    }
    if (action === 'forget') { forgetLocation(); return; }
    if (action === 'sample') { useSample({ id: 'chennai', ...SAMPLE_CITIES.chennai }); return; }
    if (action === 'preview') {
      if (preview.key) stopPreview();
      else startPreview();
      return;
    }
    if (action === 'all') { showAll = !showAll; renderPassList(); return; }
    if (action === 'compass') {
      if (compassState.on) stopCompass('');
      else startCompass();
      return;
    }
    const ics = e.target.closest('[data-ics]');
    if (ics) {
      const p = upcomingPasses().find((x) => passKey(x) === ics.dataset.ics);
      if (p) downloadIcs(p);
      return;
    }
    const row = e.target.closest('[data-pass]');
    if (row) {
      const p = view.list.find((x) => passKey(x) === row.dataset.pass);
      if (!p) return;
      selectedKey = passKey(p);
      stopPreview(false);
      updateRows(Date.now());
      drawChart();
      const s = (data.satellites || []).find((x) => x.id === p.id);
      if (s && Number.isFinite(s.lat)) flyTo(s.lat, s.lng);
    }
  });
  $('tab-sky').addEventListener('change', (e) => {
    const key = e.target.dataset.skySet;
    if (!key) return;
    settings[key] = e.target.checked;
    store.set('skySettings', settings);
    if (key === 'brightOnly') {
      view = passView();
      renderPassList();
      updateHero();
      drawChart();
    }
  });
  /* The compass and the preview stop when the tab is left or the page hidden; each starts again only from a tap. */
  const stopIfAway = () => {
    if (skyShown()) return;
    if (compassState.on) stopCompass('');
    if (preview.key) stopPreview();
  };
  document.addEventListener('visibilitychange', stopIfAway);
  new MutationObserver(stopIfAway).observe($('tab-sky'), { attributes: true, attributeFilter: ['class'] });
  setInterval(() => {
    requestPasses();
    checkAlerts();
  }, 15000);
  setInterval(() => {
    if (skyShown()) tickSky();
  }, 5000);
  /* The countdown alone, every second: text only, no propagation. */
  setInterval(() => {
    if (!skyShown() || !here()) return;
    /* Passes start as soon as the satellite catalog arrives, not on the next 15 s check. */
    if (!passes.length) requestPasses();
    updateHero();
  }, 1000);
  renderSky();
}
