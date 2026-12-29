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

/** Label for when a pass happens, in the browser's local time: "Tonight", "Tomorrow morning", ... */
export function nightLabel(t, now) {
  const days = localDay(t) - localDay(now);
  const evening = new Date(t).getHours() >= 12;
  if (days <= 0) return evening ? 'Tonight' : 'This morning';
  if (days === 1) return evening ? 'Tomorrow evening' : 'Tomorrow morning';
  return `${weekday().format(t)} ${evening ? 'evening' : 'morning'}`;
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
