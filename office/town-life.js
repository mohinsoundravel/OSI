/* Where idle agents go: the town by day, a bed of their own at night. No three.js here, so node can
   test it. The page moves people; this only chooses and reserves the spot (`taken`), which the page
   frees when a status change pulls someone back to work. */

/* The page's ordinary office routine, chosen now and then so the office is not deserted. */
const WEIGHT = { seat: 2, chair: 2, bench: 1.5, stroll: 1, stand: 1, office: 1 };
/* By team: what they go to more often than the rest. */
const LIKES = {
  lead: ['stand'], hq: ['stand'], alerts: ['seat'], dashboard: ['chair'], platform: ['chair'],
  security: ['bench', 'stroll'], office: ['bench', 'seat']
};
const LIKE = 4;
/* Seconds, [shortest, longest]. A bed is only a check for morning: its owner stays put. */
const DWELL = { seat: [30, 60], chair: [40, 90], bench: [30, 70], stroll: [6, 12], stand: [10, 20], bed: [20, 30] };
/* The label on the way there; on arrival the spot's own label takes over. */
export const GOING = {
  seat: 'going for tea', chair: 'off to the library', bench: 'off to the park',
  stroll: 'off to the park', stand: 'off to the square', bed: 'going home'
};

export const dwell = (spot, rng = Math.random) => {
  const [a, b] = DWELL[spot.type] || DWELL.stand;
  return (a + (b - a) * rng()) * 1000;
};

export function createTownLife({ spots, cast, rng = Math.random }) {
  const beds = spots.filter((s) => s.type === 'bed');
  const sleepers = cast.filter((a) => !a.roams);
  const homeOf = (id) => beds[sleepers.findIndex((a) => a.id === id)] || null;

  function choose(id, current) {
    const likes = LIKES[cast.find((a) => a.id === id)?.team] || [];
    const free = {};
    for (const s of spots) if (Object.hasOwn(WEIGHT, s.type) && (!s.taken || s === current)) (free[s.type] ||= []).push(s);
    const options = [...Object.keys(free), 'office'].map((type) => [type, WEIGHT[type] * (likes.includes(type) ? LIKE : 1)]);
    let r = rng() * options.reduce((sum, [, w]) => sum + w, 0);
    const [type] = options.find(([, w]) => (r -= w) < 0) || options.at(-1);
    return free[type]?.[Math.floor(rng() * free[type].length)] || null;
  }

  /* The spot to be at now, or null for the office routine. `current` is where the agent already is:
     returned as it is when it should not move. */
  function next(id, { night, current }) {
    const spot = night ? homeOf(id) : choose(id, current);
    if (current && current !== spot) current.taken = null;
    if (spot) spot.taken = id;
    return spot;
  }
  return { next, homeOf };
}

/* The five lines of the sign in the square. Only what the board gave: anything unread is "no data". */
export function signLines({ known, sample, busy, total, stats, runstats, meeting }) {
  const s = (known && stats) || {};
  const none = 'no data';
  const night = known && Array.isArray(runstats?.backlog) ? runstats.backlog.at(-1) : null;
  return [
    `${sample ? 'Sample · ' : ''}Busy now: ${known ? `${busy} of ${total}` : none}`,
    `Fixes merged: ${s.fixes ? `${s.fixes.merged ?? '—'}/${s.fixes.total ?? '—'}${s.fixes.commit ? ` at ${s.fixes.commit}` : ''}` : none}`,
    `Tests: ${s.tests || none}`,
    /* A night's row lists only what was missed, so a goal left out may be met or unmeasured. */
    `Warnings goal: ${night?.missed?.includes('warnings') ? `missed (${night.run})` : none}`,
    `Last meeting: ${(known && meeting?.title) || none}`
  ];
}
