/**
 * Pure helpers for the Sky tab's pass list: directions in words, grouping by night, the
 * "Bright only" rule, the next-pass line and calendar files. No DOM, no network, so the
 * observer's location never enters any of them; tests import this file directly.
 */

const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
const NAMES = {
  N: 'north', NNE: 'north-north-east', NE: 'north-east', ENE: 'east-north-east', E: 'east', ESE: 'east-south-east',
  SE: 'south-east', SSE: 'south-south-east', S: 'south', SSW: 'south-south-west', SW: 'south-west', WSW: 'west-south-west',
  W: 'west', WNW: 'west-north-west', NW: 'north-west', NNW: 'north-north-west'
};
const DAY = 86400000;
export const BRIGHT_MAG = 1.5;
export const BRIGHT_EL = 40;
/* Rows shown before "Show all": about one evening and one morning of a busy sky. */
export const LIST_COLLAPSED = 12;

export const norm360 = (a) => ((a % 360) + 360) % 360;
export const compass = (az) => COMPASS[Math.round(norm360(az) / 22.5) % 16];
export const compassName = (az) => NAMES[compass(az)];
export const shortName = (name) => String(name || '').replace(/\s*\(.*\)/, '').trim();
export const passKey = (p) => `${p.id}:${p.start}`;

/** "Appears in the NW, low (10°) → climbs to 62° in the SW → leaves in the SE" */
export function passWords(p) {
  const rise = `Appears in the ${compass(p.startAz)}, ${p.startEl <= 15 ? `low (${p.startEl}°)` : `already ${p.startEl}° up`}`;
  const top = p.maxEl - p.startEl >= 2 ? `climbs to ${p.maxEl}° in the ${compass(p.maxAz)}` : `highest ${p.maxEl}° in the ${compass(p.maxAz)}`;
  return `${rise} → ${top} → ${passEnd(p)}`;
}

/** How a pass ends: into Earth's shadow while still up (worker's optional `fades`), or setting. */
export function passEnd(p) {
  if (p.fades === true) return `fades into shadow at ${p.endEl}° in the ${compass(p.endAz)}`;
  if (!Number.isFinite(p.endEl) || p.endEl <= 12) return `sets in the ${compass(p.endAz)}`;
  return `leaves view at ${p.endEl}° in the ${compass(p.endAz)}`;
}

/** "2 h 14 min", "14 min", "3 min 20 s", "40 s". */
export function untilWords(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 5) return `${m} min${s % 60 ? ` ${s % 60} s` : ''}`;
  const mm = Math.round(s / 60);
  if (mm < 60) return `${mm} min`;
  return `${Math.floor(mm / 60)} h${mm % 60 ? ` ${mm % 60} min` : ''}`;
}

/** Bright only: magnitude <= 1.5 where the worker estimated one, else at least 40 deg up. */
export function brightOnly(passes) {
  let byMag = 0;
  let byEl = 0;
  const kept = passes.filter((p) => {
    if (Number.isFinite(p.mag)) {
      if (p.mag <= BRIGHT_MAG) { byMag++; return true; }
      return false;
    }
    if (p.maxEl >= BRIGHT_EL) { byEl++; return true; }
    return false;
  });
  return { kept, byMag, byEl };
}

const localDay = (t) => {
  const d = new Date(t);
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY;
};

let weekdayFormat = null;
const weekday = () => (weekdayFormat ||= new Intl.DateTimeFormat([], { weekday: 'long' }));
/* Until this local hour, a pass after midnight still belongs to the night before: at 20:00, a
   00:30 or 05:00 pass is "Tonight", not "Tomorrow morning". */
export const DAWN_HOUR = 6;

/** Which night (local date of its evening) or morning a time falls in. */
function slot(t) {
  const h = new Date(t).getHours();
  if (h < DAWN_HOUR) return { day: localDay(t) - 1, night: true };
  return { day: localDay(t), night: h >= 12 };
}

/** Label for when a pass happens, in the browser's local time: "Tonight", "Tomorrow morning", ... */
export function nightLabel(t, now) {
  const a = slot(t);
  const b = slot(now);
  const days = a.day - b.day;
  if (a.night) {
    if (days <= 0) return 'Tonight';
    /* After midnight, the coming evening is "This evening", not "Tomorrow night". */
    if (days === 1) return b.night && new Date(now).getHours() < DAWN_HOUR ? 'This evening' : 'Tomorrow night';
    return `${weekday().format(Date.UTC(1970, 0, 1) + a.day * DAY + 12 * 3600000)} night`;
  }
  /* A morning after the current night is "Tomorrow morning" until midnight, "This morning" after. */
  const cal = localDay(t) - localDay(now);
  if (cal <= 0) return 'This morning';
  if (cal === 1) return 'Tomorrow morning';
  return `${weekday().format(t)} morning`;
}

/** Screen rotation in degrees (clockwise screen turn as screen.orientation.angle reports it); iOS before 16.4 has only window.orientation. */
export function screenAngle(scr, win) {
  const a = scr && scr.orientation && scr.orientation.angle;
  if (Number.isFinite(a)) return norm360(a);
  const w = win && win.orientation;
  return Number.isFinite(Number(w)) && w !== null && w !== '' ? norm360(Number(w)) : 0;
}

/* ----- Chart labels: pick a spot that stays in the chart and off the other marks ----- */

/** Rough text box at a baseline point, for a sans-serif font of the given size. */
export function textBox(x, y, text, size, anchor) {
  const w = String(text).length * size * 0.56;
  const left = anchor === 'end' ? x - w : anchor === 'middle' ? x - w / 2 : x;
  return { x: left, y: y - size * 0.8, w, h: size };
}

const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
export const boxesOverlap = overlap;

/**
 * Places a label near point (px, py): tries the sides away from `away` (the chart centre) first,
 * and keeps the one with fewest collisions with `avoid` boxes, `points` (the drawn track) and the edges.
 */
export function placeLabel(px, py, text, size, { bounds, avoid = [], points = [], away = null, gap = 7 }) {
  const out = away ? [px - away[0], py - away[1]] : [0, -1];
  const len = Math.hypot(out[0], out[1]) || 1;
  const ux = out[0] / len;
  const uy = out[1] / len;
  const spots = [
    [px + ux * gap, py + uy * gap + size * 0.35, ux > 0.35 ? 'start' : ux < -0.35 ? 'end' : 'middle'],
    [px + gap, py + size * 0.35, 'start'], [px - gap, py + size * 0.35, 'end'],
    [px, py - gap, 'middle'], [px, py + gap + size * 0.8, 'middle'],
    [px + gap, py - gap * 0.7, 'start'], [px + gap, py + gap + size * 0.5, 'start'],
    [px - gap, py - gap * 0.7, 'end'], [px - gap, py + gap + size * 0.5, 'end']
  ];
  let best = null;
  spots.forEach(([x, y, anchor], i) => {
    const box = textBox(x, y, text, size, anchor);
    let score = i * 0.01;
    if (box.x < 1 || box.y < 1 || box.x + box.w > bounds.w - 1 || box.y + box.h > bounds.h - 1) score += 1000;
    for (const a of avoid) if (overlap(box, a)) score += 100;
    const pad = { x: box.x - 2, y: box.y - 2, w: box.w + 4, h: box.h + 4 };
    for (const [qx, qy] of points) if (qx >= pad.x && qx <= pad.x + pad.w && qy >= pad.y && qy <= pad.y + pad.h) score += 1;
    if (!best || score < best.score) best = { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10, anchor, box, score };
  });
  return best;
}

/** Consecutive passes sharing a label, in time order: [{ label, passes }]. */
export function groupByNight(passes, now) {
  const groups = [];
  for (const p of [...passes].sort((a, b) => a.start - b.start)) {
    const label = p.start <= now && p.end > now ? nightLabel(now, now) : nightLabel(p.start, now);
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.passes.push(p);
    else groups.push({ label, passes: [p] });
  }
  return groups;
}

/** The pass the hero line talks about: the first one in progress, else the next to start. */
export function heroPass(passes, now) {
  return passes.find((p) => p.start <= now && p.end > now) || passes.find((p) => p.start > now) || null;
}

/**
 * The hero line. `look` is { az, el } of the satellite now, when the pass is in progress.
 * Returns { live, lead, path } with plain text only.
 */
export function heroText(p, now, look) {
  const name = shortName(p.name);
  if (p.start <= now && p.end > now) {
    const az = look ? look.az : p.maxAz;
    const el = Math.round(look ? look.el : p.maxEl);
    return { live: true, lead: `Now: ${name}, look ${compass(az)} (${compassName(az)}), ${el}° up`, path: passWords(p) };
  }
  return {
    live: false,
    lead: `${name} in ${untilWords(p.start - now)}, look ${compassName(p.startAz)} (${compass(p.startAz)})`,
    path: passWords(p)
  };
}

/** "Turn left 40°" from a compass heading toward an azimuth, or "Ahead" within 10 deg. */
export function turnHint(targetAz, heading) {
  const d = Math.round(((norm360(targetAz - heading) + 540) % 360) - 180);
  if (Math.abs(d) <= 10) return { deg: d, text: 'Ahead of you' };
  if (Math.abs(d) >= 170) return { deg: d, text: 'Behind you: turn around' };
  return { deg: d, text: `Turn ${d < 0 ? 'left' : 'right'} ${Math.abs(d)}°` };
}

/** Linear look angle along a track of { t, az, el } at time t (azimuth unwrapped across north). */
export function lookAt(track, t) {
  if (!track.length) return null;
  if (t <= track[0].t) return track[0];
  for (let i = 1; i < track.length; i++) {
    const b = track[i];
    if (t > b.t) continue;
    const a = track[i - 1];
    const f = (t - a.t) / (b.t - a.t || 1);
    const daz = ((b.az - a.az + 540) % 360) - 180;
    return { t, az: norm360(a.az + daz * f), el: a.el + (b.el - a.el) * f };
  }
  return track[track.length - 1];
}

/* ----- Calendar (RFC 5545), built here and saved through a Blob URL: nothing is sent. ----- */

const icsTime = (t) => new Date(t).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const icsText = (s) => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');

/* Lines longer than 75 octets continue on the next line after a space. */
function fold(line) {
  const out = [];
  let cur = '';
  let bytes = 0;
  for (const ch of line) {
    const n = new TextEncoder().encode(ch).length;
    if (bytes + n > (out.length ? 74 : 75)) { out.push(cur); cur = ''; bytes = 0; }
    cur += ch;
    bytes += n;
  }
  out.push(cur);
  return out.join('\r\n ');
}

/** One VEVENT for a pass, UTC times, a display alarm 5 minutes before. */
export function passIcs(p, now = Date.now()) {
  const name = shortName(p.name);
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//OSI Global Monitor//Sky passes//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:pass-${p.id}-${p.start}@osi-sky`,
    `DTSTAMP:${icsTime(now)}`,
    `DTSTART:${icsTime(p.start)}`,
    `DTEND:${icsTime(Math.max(p.end, p.start + 60000))}`,
    `SUMMARY:${icsText(`${name} pass, look ${compass(p.startAz)}`)}`,
    `DESCRIPTION:${icsText(`${passWords(p)}.${Number.isFinite(p.mag) ? ` Magnitude about ${p.mag}.` : ''} Naked-eye pass predicted in the browser; times can shift by a minute as orbits are updated.`)}`,
    'TRANSP:TRANSPARENT',
    'BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${icsText(`${name} in 5 minutes, look ${compass(p.startAz)}`)}`, 'TRIGGER:-PT5M', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR'
  ];
  return lines.map(fold).join('\r\n') + '\r\n';
}

export const icsFileName = (p) => `${shortName(p.name).replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'pass'}-pass-${icsTime(p.start).slice(0, 13)}.ics`;

/* ----- Sample sky: a city picked from a link (?sky=chennai), for a visitor without GPS ----- */

/* Hard-coded, rounded to 0.01 deg; the only places a link can pick. Never stored as the user's location. */
export const SAMPLE_CITIES = Object.freeze({
  chennai: { name: 'Chennai', lat: 13.08, lng: 80.27 },
  bengaluru: { name: 'Bengaluru', lat: 12.97, lng: 77.59 },
  mumbai: { name: 'Mumbai', lat: 19.08, lng: 72.88 },
  delhi: { name: 'Delhi', lat: 28.61, lng: 77.21 },
  kolkata: { name: 'Kolkata', lat: 22.57, lng: 88.36 },
  hyderabad: { name: 'Hyderabad', lat: 17.39, lng: 78.49 },
  london: { name: 'London', lat: 51.51, lng: -0.13 },
  'new-york': { name: 'New York', lat: 40.71, lng: -74.01 }
});

/** The allow-listed city named by `?sky=` in a query string, as a copy, or null. */
export function sampleCity(search) {
  const id = String(new URLSearchParams(search).get('sky') || '').toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(SAMPLE_CITIES, id)) return null;
  return { id, ...SAMPLE_CITIES[id] };
}

/** "just now", "25 min ago", "3 h ago", "2 days ago"; null for no time. */
export function ageWords(ms) {
  if (!Number.isFinite(ms)) return null;
  const m = Math.floor(Math.max(0, ms) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

/** Sky position a fraction `f` (0 to 1) of the way through a track, for the pass preview. */
export function previewAt(track, f) {
  if (!track.length) return null;
  const a = track[0];
  const b = track[track.length - 1];
  const p = lookAt(track, a.t + Math.min(1, Math.max(0, f)) * (b.t - a.t));
  return { az: p.az, el: p.el };
}

export const ISS_ID = '25544';

/**
 * The hero for a visitor who pressed "See the ISS": the ISS pass in progress or next, else the usual
 * next pass with a plain note that the ISS has none in this window. Time order of the list is unchanged.
 */
export function issFirstHero(passes, now, hours, bright = false) {
  const iss = heroPass(passes.filter((p) => p.id === ISS_ID), now);
  if (iss) return { pass: iss, note: '' };
  const next = heroPass(passes, now);
  return { pass: next, note: next ? `No ${bright ? 'bright ' : ''}ISS pass you can see in the next ${hours} h; next visible: ${shortName(next.name)}` : '' };
}

/** A line for the ISS when the hero line talks about another satellite; null when it would repeat the hero. */
export function nextIssLine(passes, now, fmt) {
  const hero = heroPass(passes, now);
  if (!hero) return null;
  const iss = passes.find((p) => p.id === ISS_ID && p.end > now);
  if (!iss) return 'No ISS pass you can see in this window';
  if (iss === hero) return null;
  return iss.start <= now ? 'The ISS is passing now: pick it in the list' : `Next ISS pass: ${fmt(iss.start)}`;
}
