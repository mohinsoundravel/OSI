import { assertSafeXml, rawElements, firstText, allText, clampText, decodeEntities } from '../lib/xml.mjs';
import { parseCapPolygon, parseCapCircle, ringCentroid } from '../lib/geo.mjs';
import { mapLimit } from '../lib/http.mjs';
import { loadGazetteer, matchPlaces, centroidOf } from '../lib/places.mjs';

const DEFAULT_GAZETTEER = loadGazetteer();

/**
 * NDMA SACHET publishes Common Alerting Protocol (CAP 1.2) alerts via RSS.
 * Each RSS item links to a CAP XML document. CAP documents are immutable per
 * identifier, so each one is read once and kept in state until it expires (with no expiry, for
 * five days). One that cannot be fetched or parsed is retried on later runs: it may be a warning
 * behind a bad server page.
 */

const MAX_NEW_CAP_PER_RUN = 40;
const MAX_ITEMS_PER_FEED = 200;
const SEEN_LINK_TTL_MS = 7 * 24 * 3600 * 1000;
const CAP_RETRY_MS = 24 * 3600 * 1000;
/* CAP leaves <expires> optional, and an alert without it was kept for ever. IMD's longest-lead
   warnings, the district-wise warnings for days 1 to 5, end within five days of issue; nowcasts
   (3 h) and cyclone bulletins (every 3 to 6 h) end far sooner, and a warning still in force by
   then has been issued again under a new identifier. So five days from taking effect. */
const NO_EXPIRY_MAX_AGE_MS = 5 * 24 * 3600 * 1000;
/* A feed that answers but stops listing new documents looks healthy. Over six days of logs the
   all-India feed never went more than 7.5 h without one, so 12 h of silence is reported. */
const STALE_AFTER_MS = 12 * 3600 * 1000;

/** When an alert stops being active; one with no date at all is aged from when it was first read. */
const endsAt = (a, firstRead) => (a.expires ? Date.parse(a.expires) : (Date.parse(a.effective) || firstRead) + NO_EXPIRY_MAX_AGE_MS);

const KIND_PATTERNS = [
  ['dam', /\b(dams?|reservoirs?|spillways?|shutters?|sluices?|crest gates?|surplus (water|discharge)|water release|releas(e|ed|ing) of water|outflow)\b/i],
  ['flood', /\b(floods?|flooding|inundat\w*|flash flood|river|water level|danger level|warning level|overflow\w*)\b/i],
  ['heat', /\b(heat ?waves?|hot and humid|severe heat|high temperature|heat stress)\b/i],
  ['cyclone', /\b(cyclon\w*|depression|deep depression|storm surge)\b/i],
  ['rain', /\b(heavy rain\w*|extremely heavy|very heavy|rainfall)\b/i],
  ['thunderstorm', /\b(thunderstorms?|lightning|squall)\b/i],
  ['tsunami', /\btsunami\b/i]
];

export function classifyKinds(text) {
  const kinds = KIND_PATTERNS.filter(([, re]) => re.test(text)).map(([k]) => k);
  return kinds.length ? kinds : ['other'];
}

/*
 * Since early December 2026 the feed URL serves the feed rendered as HTML (a list of links to
 * FetchXMLFile, each followed by its date) instead of RSS XML; both are accepted. The date is
 * looked for only before the next link, so an item without one cannot swallow its neighbour.
 */
const HTML_ITEM = /<a\s+href="([^"]*FetchXMLFile\?identifier=[\w.-]+)"[^>]*>([\s\S]*?)<\/a>(?:(?:(?!<a\s)[\s\S])*?<span class="comments">([^<]*)<\/span>)?/gi;

export function parseRss(text) {
  assertSafeXml(text);
  const items = rawElements(text, 'item');
  if (items.length) {
    return items.slice(0, MAX_ITEMS_PER_FEED).map((item) => ({
      title: clampText(firstText(item, 'title'), 300),
      link: firstText(item, 'link'),
      guid: firstText(item, 'guid') || firstText(item, 'link'),
      pubDate: firstText(item, 'pubDate')
    })).filter((i) => i.link);
  }
  return [...text.matchAll(HTML_ITEM)].slice(0, MAX_ITEMS_PER_FEED).map(([, href, title, date]) => {
    const link = decodeEntities(href).trim();
    return { title: clampText(decodeEntities(title.replace(/<[^>]*>/g, '')), 300), link, guid: link, pubDate: (date || '').trim() };
  });
}

function pickInfo(infos) {
  const english = infos.find((i) => /^en/i.test(firstText(i, 'language')));
  return english || infos[0] || null;
}

const toIso = (v) => {
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/** CAP <geocode> pairs, e.g. LGD district codes. Kept for future code-based matching. */
function parseGeocodes(areaXml) {
  return rawElements(areaXml, 'geocode').map((g) => ({
    name: clampText(firstText(g, 'valueName'), 60),
    value: clampText(firstText(g, 'value'), 60)
  })).filter((g) => g.value).slice(0, 100);
}

export function parseCap(xml, gazetteer = DEFAULT_GAZETTEER) {
  assertSafeXml(xml);
  const [alert] = rawElements(xml, 'alert');
  if (alert === undefined) throw new Error('not a CAP document: <alert> missing');

  const identifier = firstText(alert, 'identifier');
  if (!identifier) throw new Error('CAP alert has no identifier');

  /* CAP 1.2 makes <info> optional. A Cancel without one still names what it cancels in its
     references, and rejecting it would leave the cancelled warning active. */
  const infos = rawElements(alert, 'info');
  const info = pickInfo(infos) ?? (firstText(alert, 'msgType') === 'Cancel' ? '' : null);
  if (info === null) throw new Error(`CAP alert ${identifier} has no <info>`);

  const areas = rawElements(info, 'area').map((a) => ({
    desc: clampText(firstText(a, 'areaDesc'), 300),
    polygons: allText(a, 'polygon').map((p) => parseCapPolygon(p)).filter(Boolean),
    circles: allText(a, 'circle').map((c) => parseCapCircle(c)).filter(Boolean),
    geocodes: parseGeocodes(a)
  }));

  const polygons = areas.flatMap((a) => a.polygons).slice(0, 50);
  const circles = areas.flatMap((a) => a.circles).slice(0, 50);

  const event = clampText(firstText(info, 'event'), 120);
  const headline = clampText(firstText(info, 'headline'), 300);
  const areaText = areas.map((a) => a.desc).join('; ');

  /* District names: prefer areaDesc. Some alerts only say "10 districts of Kerala" and list
     the districts in the headline; fall back to the headline only for a state the gazetteer
     covers, and keep only that state's districts (a Lakshadweep alert whose headline also
     mentions Kerala must not be placed in Kerala). */
  let places = matchPlaces(areaText, gazetteer);
  if (!places.length) {
    const states = [...areaText.matchAll(/\bof\s+([A-Za-z &]+?)\s*(?:;|$)/g)].map((m) => m[1].trim().toLowerCase());
    if (states.length) {
      places = matchPlaces(headline, gazetteer).filter((p) => states.includes(p.state.toLowerCase()));
    }
  }
  places = places.slice(0, 40);

  const anchor = polygons.length ? ringCentroid(polygons[0])
    : circles[0] ? { lat: circles[0].lat, lng: circles[0].lng }
    : centroidOf(places);
  const description = clampText(firstText(info, 'description'), 2000);
  const instruction = clampText(firstText(info, 'instruction'), 1000);

  return {
    identifier: clampText(identifier, 200),
    sender: clampText(firstText(alert, 'sender'), 200),
    senderName: clampText(firstText(info, 'senderName'), 200),
    sent: toIso(firstText(alert, 'sent')),
    status: firstText(alert, 'status'),
    msgType: firstText(alert, 'msgType'),
    scope: firstText(alert, 'scope'),
    references: clampText(firstText(alert, 'references'), 2000),
    categories: allText(info, 'category').slice(0, 10),
    event,
    urgency: firstText(info, 'urgency'),
    severity: firstText(info, 'severity'),
    certainty: firstText(info, 'certainty'),
    headline,
    description,
    instruction,
    effective: toIso(firstText(info, 'effective')) || toIso(firstText(alert, 'sent')),
    onset: toIso(firstText(info, 'onset')),
    expires: toIso(firstText(info, 'expires')),
    web: clampText(firstText(info, 'web'), 500),
    areaDesc: clampText(areas.map((a) => a.desc).filter(Boolean).join('; '), 600),
    polygons,
    circles,
    places,
    geocodes: areas.flatMap((a) => a.geocodes).slice(0, 100),
    locatedBy: polygons.length || circles.length ? 'geometry' : places.length ? 'district-names' : 'none',
    lat: anchor ? anchor.lat : null,
    lng: anchor ? anchor.lng : null,
    kinds: classifyKinds(`${event} ${headline} ${description}`)
  };
}

/**
 * Refreshes the set of active SACHET alerts.
 *   prev:      { [identifier]: alert } carried over from the last run.
 *   seenLinks: { [capUrl]: epochMs } of CAP documents already read, including
 *              ones rejected as tests or expired, so nothing is downloaded twice.
 *              Also holds { ['superseded:' + identifier]: epochMs } for cancelled or replaced
 *              alerts, so one that could only be read after its Cancel/Update is not revived.
 *   failedLinks: { [capUrl]: { since, lastTry, error } } of documents still being retried.
 *   freshness: { lastNewAt, newestInFeed } when a feed last listed a document not seen before,
 *              and the newest item date a feed has listed (ISO strings).
 * Returns { active, seenLinks, failedLinks, failing, gaveUp, fetched, errors, feedsOk, freshness, stale },
 * stale being the reason when no new document has been listed for 12 h, else null.
 */
export async function fetchSachet({ http, feeds, prev = {}, seenLinks = {}, failedLinks = {}, freshness = {}, now = Date.now(), log = () => {} }) {
  const active = {};
  for (const [id, a] of Object.entries(prev)) {
    if (endsAt(a, seenLinks[a.link] ?? now) > now) active[id] = a;
  }
  const seen = {};
  for (const [link, ts] of Object.entries(seenLinks)) {
    if (now - ts < SEEN_LINK_TTL_MS) seen[link] = ts;
  }
  for (const a of Object.values(active)) seen[a.link] = seen[a.link] || now;
  const failed = { ...failedLinks };

  /* A cache in front of the feed must not hide new documents; CAP documents never change. */
  const feedResults = await mapLimit(feeds, 3, (url) => http.getText(url, { conditional: true, fresh: true }));
  const errors = [];
  const items = [];
  let feedsOk = 0;
  let unchanged = 0;
  feedResults.forEach((r, i) => {
    if (!r.ok) {
      errors.push(`${feeds[i]}: ${r.error.message}`);
      return;
    }
    if (r.value.notModified) {
      feedsOk++;
      unchanged++;
      return;
    }
    try {
      /* A national feed is never empty: zero items means the format changed, and counts as a
         failure so the degraded notice fires instead of a silent "all quiet". */
      const parsed = parseRss(r.value.text);
      if (!parsed.length) throw new Error('feed answered but no alert items could be parsed (format change?)');
      items.push(...parsed);
      feedsOk++;
    } catch (err) {
      errors.push(`${feeds[i]}: ${err.message}`);
    }
  });
  const feedErrors = errors.length;

  /* Retries come from state, not the feed (it may be unchanged, or have dropped the item), and
     go after the untried documents so they cannot crowd those out. */
  const untried = new Set(items.map((i) => i.link).filter((l) => !Object.hasOwn(seen, l) && !Object.hasOwn(failed, l)));

  /* State from before this was recorded: the last document read is the best guess. */
  const lastRead = Math.max(0, ...Object.entries(seenLinks).filter(([k]) => !k.startsWith('superseded:')).map(([, ts]) => ts));
  const lastNewAt = untried.size ? now : Date.parse(freshness.lastNewAt) || lastRead || now;
  const newestListed = Math.max(0, ...items.map((i) => Date.parse(i.pubDate)).filter(Number.isFinite));
  const newestInFeed = newestListed ? new Date(newestListed).toISOString() : freshness.newestInFeed || null;
  const silentMs = now - lastNewAt;
  const stale = silentMs >= STALE_AFTER_MS
    ? `no new official alert for ${Math.floor(silentMs / 3600000)} h (newest in feed: ${newestInFeed || 'unknown'})`
    : null;
  const retries = Object.keys(failed).sort((a, b) => failed[a].lastTry - failed[b].lastTry);
  const fresh = [...untried, ...retries].slice(0, MAX_NEW_CAP_PER_RUN).map((link) => ({ link }));
  const capResults = await mapLimit(fresh, 4, async (item) => {
    const { text } = await http.getText(item.link);
    return { ...parseCap(text), link: item.link };
  });

  let fetched = 0;
  const gaveUp = [];
  capResults.forEach((r, i) => {
    const { link } = fresh[i];
    if (!r.ok) {
      const since = failed[link]?.since ?? now;
      const error = String(r.error.message).slice(0, 200);
      if (now - since < CAP_RETRY_MS) {
        failed[link] = { since, lastTry: now, error };
        errors.push(`CAP ${link}: ${error}`);
      } else {
        delete failed[link];
        seen[link] = now;
        gaveUp.push({ link, error });
        log(`sachet: gave up on ${link} after 24 h: ${error}`);
      }
      return;
    }
    delete failed[link];
    seen[link] = now;
    const a = r.value;
    if (a.status !== 'Actual') return;
    /* CAP references are "sender,identifier,sent" triples. Updates and cancels supersede them,
       also when they have themselves expired by the time they are read. */
    if (a.msgType === 'Update' || a.msgType === 'Cancel') {
      for (const ref of a.references.split(/\s+/)) {
        const refId = ref.split(',')[1];
        if (refId && refId !== a.identifier) seen[`superseded:${refId}`] = now;
      }
    }
    if (endsAt(a, now) <= now) return;
    fetched++;
    if (a.msgType === 'Cancel') return;
    active[a.identifier] = a;
  });

  /* After the whole batch: a reference may have been read before or after its target. */
  for (const id of Object.keys(active)) {
    if (Object.hasOwn(seen, `superseded:${id}`)) delete active[id];
  }

  /* Ahead of single-document errors, so the short warning list in latest.json keeps them; behind
     feed errors, because the first entry is what a total outage reports. */
  errors.splice(feedErrors, 0, ...gaveUp.map((g) => `gave up on CAP ${g.link}: ${g.error}`));
  const failing = Object.keys(failed).length;

  const served = feedResults.filter((r) => r.ok).map(({ value: { meta = {} } }) => [
    `feed ${meta.status ?? '?'}`, `newest item ${newestInFeed || 'unknown'}`,
    meta.date && `Date ${meta.date}`, meta.lastModified && `Last-Modified ${meta.lastModified}`,
    meta.age && `Age ${meta.age} s`, meta.etag && `ETag ${meta.etag}`
  ].filter(Boolean).join(', '));
  log(`sachet: ${feedsOk}/${feeds.length} feeds ok (${unchanged} unchanged), ${fresh.length} new items, ${fetched} CAP alerts accepted, ${Object.keys(active).length} active, ${failing} unreadable${served.map((f) => `; ${f}`).join('')}`);
  return { active, seenLinks: seen, failedLinks: failed, failing, gaveUp, fetched, errors, feedsOk, freshness: { lastNewAt: new Date(lastNewAt).toISOString(), newestInFeed }, stale };
}
