/* The office's public build log, office/public.json: what signed-out visitors see. It is made from git
   history alone (scripts/office-public.mjs), never from the private board, and only the fields listed
   here may appear in it. No three.js here, so node can test it. */

/* Outside agents who build for the project without a desk in the office. */
export const GUESTS = { ag1: 'Antigravity' };

export const TOP_KEYS = ['repo', 'updated', 'counts', 'ships'];
export const COUNT_KEYS = ['commits', 'reviews', 'tests'];
export const SHIP_KEYS = ['sha', 'date', 'subject', 'builtBy', 'reviewedBy'];
export const MAX_SHIPS = 60;

/* Text that must never reach the public file: credentials, and the shapes of the private board's
   notes, findings and reviews. A commit subject that matches is withheld, not copied. */
export const PRIVATE = [
  /sb_(secret|publishable)_/i,
  /\beyJ[\w-]{10,}\.[\w-]{10,}/,
  /\bgh[opsur]_[A-Za-z0-9]{20,}/,
  /github_pat_/i,
  /\bsk-[\w-]{16,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /AIza[\w-]{35}/,
  /\b\d{8,10}:[\w-]{35}\b/,
  /-----BEGIN [A-Z ]*KEY/,
  /\b(password|passwd|secret|token|api[_-]?key)\s*[:=]/i,
  /[\w.+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/,
  /dyklaljuissqkduwhksf|pqoenpltdvgqkndcqzlo|supabase\.co/i,
  /\b(LESSON|PLAN|VERDICT|FINDING|NOTE|CLAIM)\s*:/i,
  /\b(sev|severity)\s*[:=]\s*(critical|high|medium|low)\b/i,
  /"(quote|similarTo|claim|finding|turns|ledger)"\s*:/i
];
export const isPrivate = (s) => PRIVATE.some((re) => re.test(s));

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z$/;
const SHA = /^[0-9a-f]{7,12}$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;
const need = (ok, what) => { if (!ok) throw new Error(`public log: ${what}`); };
const onlyKeys = (o, keys, what) => {
  need(o && typeof o === 'object' && !Array.isArray(o), `${what} is not an object`);
  for (const k of Object.keys(o)) need(keys.includes(k), `${what} has a field not allowed: ${k}`);
};

/* Throws unless `doc` has exactly the allowed shape, names only `ids` (roster ids) or guests, and
   holds no string that looks private. Returns it. */
export function checkPublic(doc, ids) {
  const known = new Set([...ids, ...Object.keys(GUESTS)]);
  onlyKeys(doc, TOP_KEYS, 'the file');
  need(REPO.test(doc.repo) && ISO.test(doc.updated), 'repo or updated');
  onlyKeys(doc.counts, COUNT_KEYS, 'counts');
  for (const k of COUNT_KEYS) need(Number.isInteger(doc.counts[k]) && doc.counts[k] >= 0, `counts.${k}`);
  need(Array.isArray(doc.ships) && doc.ships.length <= MAX_SHIPS, 'ships');
  for (const s of doc.ships) {
    onlyKeys(s, SHIP_KEYS, 'a ship');
    need(SHA.test(s.sha) && ISO.test(s.date), `ship ${s.sha} sha or date`);
    need(typeof s.subject === 'string' && s.subject.length > 0 && s.subject.length <= 120, `ship ${s.sha} subject`);
    need(s.builtBy === null || known.has(s.builtBy), `ship ${s.sha} builtBy`);
    need(Array.isArray(s.reviewedBy) && s.reviewedBy.every((r) => known.has(r)) && new Set(s.reviewedBy).size === s.reviewedBy.length, `ship ${s.sha} reviewedBy`);
  }
  const strings = [];
  const walk = (v) => { if (typeof v === 'string') strings.push(v); else if (v && typeof v === 'object') Object.values(v).forEach(walk); };
  walk(doc);
  const bad = strings.find(isPrivate);
  need(bad === undefined, `a value looks private: ${String(bad).slice(0, 40)}`);
  return doc;
}

/* Who built and reviewed a commit, as roster ids, from its own lines ("Built-by: Gayathri (Dashboard)",
   "Reviewed-by: ...") or, for a merge, its subject: "Merge X (Gayathri, reviewed by Sandhanam)",
   "Merge Dilli's office fixes" or "Merge fix/e-pf1". `cast` is the roster's cast. */
export function parseCredits(subject, body, cast) {
  const byName = new Map([...cast.map((a) => [a.name.toLowerCase(), a.id]), ...Object.entries(GUESTS).map(([id, n]) => [n.toLowerCase(), id])]);
  const ids = new Set([...cast.map((a) => a.id), ...Object.keys(GUESTS)]);
  const idOf = (name) => byName.get(String(name).trim().replace(/\s*\(.*\)\s*$/, '').trim().toLowerCase()) || null;
  let builtBy = null;
  const reviewedBy = [];
  const review = (id) => { if (id && !reviewedBy.includes(id)) reviewedBy.push(id); };
  for (const m of String(body).matchAll(/^Built-by:\s*(.+)$/gim)) builtBy ||= idOf(m[1]);
  for (const m of String(body).matchAll(/^Reviewed-by:\s*(.+)$/gim)) review(idOf(m[1]));
  const merge = /^Merge\b/.test(subject);
  const credit = merge && /\(([^()]*)\)\s*$/.exec(subject);
  if (credit) {
    const [who, reviewers = ''] = credit[1].split(/,?\s*\breviewed by\b\s*/i);
    builtBy ||= idOf(who);
    for (const r of reviewers.split(/,|\band\b/)) if (r.trim()) review(idOf(r));
  }
  const owner = merge && /^Merge (?:branch '[^']*' of \S+ )?([\w-]+)'s\b/.exec(subject);
  if (owner) builtBy ||= idOf(owner[1]);
  const branch = merge && /^Merge (?:branch ')?((?:fix|build)\/[\w./-]+)/.exec(subject);
  if (branch) builtBy ||= branch[1].split(/[/.-]/).find((t) => ids.has(t)) || null;
  return { builtBy, reviewedBy: reviewedBy.filter((r) => r !== builtBy) };
}

/* The town square's sign in the public view: counts from git, and the newest ship. */
export function publicSignLines(doc) {
  const last = doc?.ships?.[0];
  return [
    'Recent public work',
    `Commits on main: ${doc?.counts?.commits ?? 'no data'}`,
    `Reviewed: ${doc?.counts?.reviews ?? 'no data'}`,
    `Test cases: ${doc?.counts?.tests ?? 'no data'}`,
    `Last ship: ${last ? last.subject : 'no data'}`
  ];
}
