'use strict';
/*
 * Visible satellite passes for one observer, off the main thread.
 *
 * A pass is visible to the naked eye when, at the same moment:
 *  - the satellite is at least MIN_ELEV degrees above the observer's horizon,
 *  - the observer is in darkness (Sun at least 6 degrees below the horizon), and
 *  - the satellite is in sunlight (outside the Earth's cylindrical shadow).
 * The page sends the bright-satellite TLEs and the observer; this worker searches the
 * next hours in 30 s steps, refines each edge to about 2 s, and returns the passes.
 * The observer's position never leaves the browser.
 *
 * Speed: the Sun and the observer do not depend on the satellite, so the dark samples of
 * the 30 s grid are found once per request and satellites are propagated only there (and
 * one step before each dark stretch, so a pass that starts at dusk is refined as before).
 * A satellite far below the horizon cannot reach MIN_ELEV for a while, bounded by its
 * fastest angular rate from the TLE, so those samples are skipped (see safeSteps).
 */
importScripts('vendor/satellite.min.js');

const DEG = Math.PI / 180;
const RE = 6378.137;
const AU_KM = 149597870.7;
const STEP_S = 30;
const MIN_ELEV = 10;
const SUN_MAX_ALT = -6;
/* ISS standard magnitude (1,000 km range, half lit), the usual reference value. */
const STD_MAG = { 25544: -1.8 };

/* Skip-ahead bound (safeSteps). WGS-72 mu, as SGP4 uses; Earth's rotation rate. */
const MU_KM3_S2 = 398600.8;
const OMEGA_EARTH = 7.2921159e-5;
/* Lowest observer distance from the Earth's centre: polar radius less a few km of depression. */
const OBS_R_MIN_KM = 6350;
/* Geocentric elevation the satellite must reach to be MIN_ELEV above the geodetic horizon:
 * the two verticals differ by at most 0.2 deg, and a further 0.8 deg is spare. */
const SKIP_ELEV = (MIN_ELEV - 1) * DEG;
/* SGP4's osculating orbit wanders from the mean elements (short-period terms, drag, lunisolar
 * terms over 36 h): allow 20% on the angular rate and 2% plus 30 km on the apogee. */
const RATE_MARGIN = 1.2;
const APOGEE_MARGIN = 1.02;
const APOGEE_PAD_KM = 30;

/** Low-precision solar position (about 0.01 deg), as an ECI unit vector. */
function sunEci(date) {
  const d = date.getTime() / 86400000 + 2440587.5 - 2451545.0;
  const g = (357.529 + 0.98560028 * d) * DEG;
  const q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * DEG;
  const e = (23.439 - 0.00000036 * d) * DEG;
  return { x: Math.cos(L), y: Math.cos(e) * Math.sin(L), z: Math.sin(e) * Math.sin(L) };
}

/** The observer's ECF position and horizon frame, once per request (same arithmetic as satellite.ecfToLookAngles). */
function observerFrame(obs) {
  const sLat = Math.sin(obs.latitude);
  const cLat = Math.cos(obs.latitude);
  const sLon = Math.sin(obs.longitude);
  const cLon = Math.cos(obs.longitude);
  const ecf = satellite.geodeticToEcf(obs);
  return {
    ecf, r: Math.hypot(ecf.x, ecf.y, ecf.z),
    sLat_cLon: sLat * cLon, sLat_sLon: sLat * sLon, cLat,
    sLon, cLon, cLat_cLon: cLat * cLon, cLat_sLon: cLat * sLon, sLat
  };
}

function toEcf(eci, cg, sg) {
  return { x: eci.x * cg + eci.y * sg, y: eci.x * -sg + eci.y * cg, z: eci.z };
}

function lookAngles(f, ecf) {
  const n = ecf.x - f.ecf.x;
  const d = ecf.y - f.ecf.y;
  const i = ecf.z - f.ecf.z;
  const topS = f.sLat_cLon * n + f.sLat_sLon * d - f.cLat * i;
  const topE = -f.sLon * n + f.cLon * d;
  const topZ = f.cLat_cLon * n + f.cLat_sLon * d + f.sLat * i;
  const range = Math.sqrt(topS * topS + topE * topE + topZ * topZ);
  return { azimuth: Math.atan2(-topE, topS) + Math.PI, elevation: Math.asin(topZ / range), rangeSat: range };
}

/** Everything about one instant that does not depend on the satellite. */
function skyAt(f, t) {
  const date = new Date(t);
  const gmst = satellite.gstime(date);
  const cg = Math.cos(gmst);
  const sg = Math.sin(gmst);
  const sun = sunEci(date);
  const sunLook = lookAngles(f, toEcf({ x: sun.x * AU_KM, y: sun.y * AU_KM, z: sun.z * AU_KM }, cg, sg));
  return { t, date, cg, sg, sun, dark: sunLook.elevation / DEG <= SUN_MAX_ALT };
}

/** True when the satellite (ECI km) is outside the Earth's shadow cylinder. */
function sunlit(r, s) {
  const dot = r.x * s.x + r.y * s.y + r.z * s.z;
  if (dot > 0) return true;
  const px = r.x - dot * s.x;
  const py = r.y - dot * s.y;
  const pz = r.z - dot * s.z;
  return Math.hypot(px, py, pz) > RE;
}

function stateAt(rec, f, sky) {
  let pv;
  try { pv = satellite.propagate(rec, sky.date); } catch { return null; }
  if (!pv || !pv.position || !Number.isFinite(pv.position.x)) return null;
  const ecf = toEcf(pv.position, sky.cg, sky.sg);
  const la = lookAngles(f, ecf);
  const elev = la.elevation / DEG;
  const lit = sunlit(pv.position, sky.sun);
  return {
    t: sky.t, elev, az: la.azimuth / DEG, rangeKm: la.rangeSat,
    visible: elev >= MIN_ELEV && lit && sky.dark, lit, dark: sky.dark, ecf, sky
  };
}

/** Phase angle (Sun-satellite-observer) for the magnitude estimate. */
function phaseOf(f, st) {
  const toObs = { x: f.ecf.x - st.ecf.x, y: f.ecf.y - st.ecf.y, z: f.ecf.z - st.ecf.z };
  const sunEcf = toEcf(st.sky.sun, st.sky.cg, st.sky.sg);
  const n = Math.hypot(toObs.x, toObs.y, toObs.z);
  const cosPhase = (toObs.x * sunEcf.x + toObs.y * sunEcf.y + toObs.z * sunEcf.z) / n;
  return Math.acos(Math.max(-1, Math.min(1, cosPhase)));
}

/**
 * Bound for skipping: to be MIN_ELEV above the horizon the satellite must be within a central
 * angle PSI of the observer, largest at apogee: PSI = acos(r_obs cos(el) / r_apo) - el. The
 * central angle changes no faster than the satellite's angular rate about the Earth's centre
 * (at most n (1+e)^2 / (1-e^2)^1.5, at perigee) plus the Earth's rotation. This holds for any
 * orbit; for MEO/GEO PSI is wide and the rate slow, so the bound simply skips less often.
 */
function skipModel(rec) {
  const n = rec.no / 60;
  const e = rec.ecco;
  if (!(n > 0) || !(e >= 0 && e < 1)) return null;
  const a = Math.cbrt(MU_KM3_S2 / (n * n));
  const apogee = a * (1 + e) * APOGEE_MARGIN + APOGEE_PAD_KM;
  const c = (OBS_R_MIN_KM / apogee) * Math.cos(SKIP_ELEV);
  if (!(c < 1)) return null;
  const psi = Math.acos(c) - SKIP_ELEV;
  const rate = (n * (1 + e) * (1 + e) / Math.pow(1 - e * e, 1.5) + OMEGA_EARTH) * RATE_MARGIN;
  return { cosPsi: Math.cos(psi), psi, radPerStep: rate * STEP_S, apogee };
}

/** Grid steps ahead that are certainly below MIN_ELEV, given this sample. */
function safeSteps(model, f, st) {
  const r = Math.hypot(st.ecf.x, st.ecf.y, st.ecf.z);
  /* A stale or decaying TLE can put the satellite outside the orbit the bound assumes: no skip then. */
  if (!(r <= model.apogee)) return 0;
  const cos = (st.ecf.x * f.ecf.x + st.ecf.y * f.ecf.y + st.ecf.z * f.ecf.z) / (r * f.r);
  if (!(cos < model.cosPsi)) return 0;
  return Math.floor((Math.acos(Math.max(-1, cos)) - model.psi) / model.radPerStep);
}

/** Bisects between a non-visible and a visible state to within ~2 s; returns both sides. */
function refine(rec, f, outSt, inSt) {
  let a = outSt.t;
  let b = inSt.t;
  let aSt = outSt;
  let bSt = inSt;
  while (Math.abs(b - a) > 2000) {
    const m = (a + b) / 2;
    const st = stateAt(rec, f, skyAt(f, m));
    if (st && st.visible) { b = m; bSt = st; } else { a = m; aSt = st; }
  }
  return { inside: bSt, outside: aSt };
}

function magnitude(noradId, f, st) {
  const std = STD_MAG[noradId];
  if (!Number.isFinite(std) || !st) return null;
  /* Diffuse sphere phase law. */
  const p = phaseOf(f, st);
  const fr = (Math.sin(p) + (Math.PI - p) * Math.cos(p)) / Math.PI;
  if (fr <= 0) return null;
  return Math.round((std - 15 + 5 * Math.log10(st.rangeKm) - 2.5 * Math.log10(fr / 0.5)) * 10) / 10;
}

self.onmessage = (e) => {
  const m = e.data || {};
  if (m.type !== 'passes') return;
  const obs = { latitude: m.observer.lat * DEG, longitude: m.observer.lng * DEG, height: (m.observer.heightM || 0) / 1000 };
  const f = observerFrame(obs);
  const start = m.start;
  const end = start + (m.hours || 36) * 3600 * 1000;
  const grid = [];
  for (let t = start; t <= end; t += STEP_S * 1000) grid.push(skyAt(f, t));
  const last = grid.length - 1;
  /* nextNeeded[k]: first sample at or after k that is dark or just before a dark one. */
  const nextNeeded = new Int32Array(grid.length + 1).fill(grid.length);
  for (let k = last; k >= 0; k--) {
    nextNeeded[k] = grid[k].dark || (k < last && grid[k + 1].dark) ? k : nextNeeded[k + 1];
  }
  const passes = [];
  for (const sat of m.sats || []) {
    let rec;
    try { rec = satellite.twoline2satrec(sat.l1, sat.l2); } catch { continue; }
    const model = skipModel(rec);
    let prev = null;
    let current = null;
    let k = 0;
    while (k <= last) {
      if (!current && nextNeeded[k] !== k) {
        k = nextNeeded[k];
        prev = null;
        continue;
      }
      const st = stateAt(rec, f, grid[k]);
      if (!st) { prev = null; k++; continue; }
      if (st.visible && !current) {
        const first = prev && !prev.visible ? refine(rec, f, prev, st).inside : st;
        current = { start: first, max: st, last: st };
      } else if (st.visible && current) {
        if (st.elev > current.max.elev) current.max = st;
        current.last = st;
      } else if (!st.visible && current) {
        const edge = refine(rec, f, st, current.last);
        const out = edge.outside;
        const fades = !!out && out.elev >= MIN_ELEV && out.dark && !out.lit;
        passes.push(finish(sat, rec, f, current, edge.inside || current.last, fades));
        current = null;
      }
      prev = st;
      const skip = !st.visible && model ? safeSteps(model, f, st) : 0;
      k += Math.max(1, skip);
    }
    if (current) passes.push(finish(sat, rec, f, current, current.last, false));
  }
  passes.sort((a, b) => a.start - b.start);
  self.postMessage({ type: 'passes', requestId: m.requestId, observer: m.observer, computedAt: Date.now(), passes });
};

function finish(sat, rec, f, p, last, fades) {
  /* Refine the culmination on a 5 s grid around the best coarse sample. */
  let best = p.max;
  for (let t = p.max.t - 30000; t <= p.max.t + 30000; t += 5000) {
    const st = stateAt(rec, f, skyAt(f, t));
    if (st && st.visible && st.elev > best.elev) best = st;
  }
  const pass = {
    id: sat.id, name: sat.name,
    start: p.start.t, end: last.t, durationS: Math.round((last.t - p.start.t) / 1000),
    startAz: Math.round(p.start.az), startEl: Math.round(p.start.elev),
    maxT: best.t, maxEl: Math.round(best.elev), maxAz: Math.round(best.az),
    endAz: Math.round(last.az), endEl: Math.round(last.elev),
    mag: magnitude(Number(sat.id), f, best)
  };
  /* The pass ends because the satellite enters the Earth's shadow, high in a dark sky. */
  if (fades) pass.fades = true;
  return pass;
}
