/**
 * Telegram commands, answered from the poll that follows them (so replies can take up
 * to about 15 minutes; there is no always-on server).
 *
 * Security: only messages from the configured chat are answered; everything else is
 * ignored without a reply, so a stranger who finds the bot learns nothing. Message
 * text is never echoed or logged, replies are plain text (no parse_mode), and at most
 * a few replies are sent per run.
 */

/* index.mjs imports this file too; the cycle is safe while AUXILIARY is only read inside functions. */
import { AUXILIARY } from './index.mjs';

const MAX_REPLIES_PER_RUN = 5;
const MAX_FEEDBACK_PER_RUN = 20;
/* The dashboard's limit for calling poller output stale. */
const OLD_DATA_MS = 90 * 60 * 1000;
const HELP = [
  'OSI monitor commands (answered within about 15 minutes):',
  '/status - data age, sources, alert count',
  '/alerts - active alerts in your zones',
  '/dams - reservoir levels, inflow and outflow',
  '/rain - wettest districts in the 3-day forecast',
  '/digest - the morning digest, now',
  '/review - alert review for the last 7 days',
  '/brief - link to the latest weekly disaster brief',
  '/sitrep - situation brief written by the AI agent from current data',
  '/mute <group> [days] - pause one kind of alert (still recorded)',
  '/unmute <group>, /muted - lift or list mutes',
  '/help - this list',
  'Tap Useful or Noise under an alert to tune the weekly review.'
].join('\n');

const fmtInt = (v) => (Number.isFinite(v) ? Math.round(v).toLocaleString('en-IN') : '?');
const istTime = (iso) => {
  const d = new Date(Date.parse(iso) + 5.5 * 3600 * 1000);
  return Number.isFinite(d.getTime()) ? `${d.toISOString().slice(11, 16)} IST ${d.toISOString().slice(0, 10)}` : 'unknown';
};

/* Why the alert list may be incomplete: an empty list must not read as all clear. */
function alertCaveats(latest, now) {
  const lines = [];
  const sachet = latest.health?.sachet;
  if (sachet?.ok !== true) {
    /* The poller reports a silent feed as not ok with this error. Other errors can quote the feed, so none is echoed. */
    const silent = /^no new official alert for (\d+) h/.exec(String(sachet?.error));
    lines.push(silent
      ? `Caution: no new official alert from SACHET for ${silent[1]} h; the feed may be stuck and warnings may be missing. Check the SACHET app.`
      : 'Caution: the official alert source (SACHET) is not working properly, so warnings may be missing. Check the SACHET app.');
  }
  /* A failing source serves its last snapshot, so a new event from it cannot appear. */
  const failing = Object.entries(latest.health || {})
    .filter(([name, h]) => name !== 'sachet' && !AUXILIARY.has(name) && h?.ok !== true).map(([name]) => name);
  if (failing.length) lines.push(`Caution: these sources are failing, so new warnings from them may be missing: ${failing.join(', ')}.`);
  const age = now - Date.parse(latest.generatedAt);
  if (!(age <= OLD_DATA_MS)) {
    lines.push(Number.isFinite(age)
      ? `Caution: this data is over 90 minutes old (updated ${istTime(latest.generatedAt)}), so newer warnings may be missing.`
      : 'Caution: the age of this data is unknown, so newer warnings may be missing.');
  }
  return lines;
}

/**
 * Builds the reply for one command from the run's published outputs. ctx supplies the
 * digest, review, brief link, mute handling and the AI situation brief (absent in older
 * callers and tests). Returns a string, or a promise of one for /sitrep.
 */
export function answerCommand(command, latest, ctx = {}) {
  const cmd = String(command).trim().split(/[\s@]/)[0].toLowerCase();
  const active = Array.isArray(latest.active) ? latest.active : [];
  const rank = { critical: 3, high: 2, medium: 1, low: 0 };
  switch (cmd) {
    case '/start':
    case '/help':
      return HELP;
    case '/status': {
      const health = Object.entries(latest.health || {});
      const failing = health.filter(([, h]) => !h.ok).map(([k]) => k);
      const bySev = ['critical', 'high', 'medium', 'low'].map((s) => [s, active.filter((a) => a.severity === s).length]).filter(([, n]) => n);
      const lost = latest.notifications?.undelivered;
      return [
        `OSI monitor, updated ${istTime(latest.generatedAt)}`,
        `Sources ok ${health.length - failing.length}/${health.length}${failing.length ? ` (failing: ${failing.join(', ')})` : ''}`,
        `Active alerts: ${active.length}${bySev.length ? ` (${bySev.map(([s, n]) => `${n} ${s}`).join(', ')})` : ''}`,
        `Heartbeat: ${latest.heartbeat?.ok ? 'ok' : latest.heartbeat?.configured ? 'failing' : 'not configured'}`,
        ...(lost?.waiting || lost?.gaveUp ? [`Undelivered alerts: ${lost.waiting} waiting to retry, ${lost.gaveUp} given up`] : [])
      ].join('\n');
    }
    case '/alerts': {
      const caveats = alertCaveats(latest, ctx.now ?? Date.now());
      if (!active.length) return [...caveats, 'No active alerts in your zones.'].join('\n');
      const top = [...active].sort((a, b) => rank[b.severity] - rank[a.severity]).slice(0, 12);
      return [...caveats, `Active alerts (${active.length}):`, ...top.map((a) => `- [${a.severity}] ${a.title} (${a.origin})`)].join('\n');
    }
    case '/dams': {
      const r = latest.layers?.reservoirs;
      const items = Array.isArray(r?.items) ? r.items : [];
      if (!items.length) return 'No reservoir data yet.';
      const rows = [...items].sort((a, b) => (b.pctDepth ?? 0) - (a.pctDepth ?? 0)).map((d) => {
        const change = Number.isFinite(d.levelChangeFt) && d.levelChangeFt !== 0 ? ` (${d.levelChangeFt > 0 ? '+' : ''}${d.levelChangeFt} ft)` : '';
        return `- ${d.name}: ${d.levelFt ?? '?'}/${d.fullFt} ft${change}, in ${fmtInt(d.inflow)}, out ${fmtInt(d.outflow)}`;
      });
      return [`Reservoirs as on ${r.date} (level/full; cusecs):`, ...rows].join('\n');
    }
    case '/rain': {
      const rain = Array.isArray(latest.layers?.rain) ? latest.layers.rain : [];
      if (!rain.length) return 'No rain forecast data yet.';
      const top = rain.filter((x) => x.state === 'Tamil Nadu' || x.state === 'Puducherry')
        .sort((a, b) => (b.next72 || 0) - (a.next72 || 0)).slice(0, 10);
      return ['Wettest districts, next 3 days (model; IMD heavy is 64.5 mm/day):',
        ...top.map((x) => `- ${x.name}: ${x.next72} mm total, ${x.peakMm} mm on ${x.peakDate}`)].join('\n');
    }
    case '/digest':
      return ctx.digest ? ctx.digest() : 'The digest is not available in this run.';
    case '/review':
      return ctx.review ? ctx.review() : 'The review is not available in this run.';
    case '/sitrep':
      if (!ctx.sitrep) return 'The AI situation brief is not set up (no model API key).';
      return ctx.sitrep().then((text) => text || 'The AI situation brief failed this time (free-tier limit or model error); /digest has the rule-based summary.');
    case '/brief':
      return ctx.briefUrl ? `Latest weekly disaster brief: ${ctx.briefUrl}` : 'No weekly brief yet; the first one is written on Sunday morning.';
    case '/mute':
    case '/unmute':
    case '/muted':
      return ctx.mute ? ctx.mute(String(command)) : 'Muting is not available in this run.';
    default:
      return `Unknown command. ${HELP}`;
  }
}

/**
 * Reads pending updates once, answers commands from the owner's chat, records feedback
 * button taps, and returns the next offset. Errors (including a webhook conflict,
 * HTTP 409) leave the offset as is.
 */
export async function handleCommands({ token, chatId, offset = 0, latest, send, ctx = {}, fetchImpl = globalThis.fetch, log = () => {} }) {
  if (!token || !chatId) return { offset, handled: 0, feedback: [] };
  let updates;
  try {
    const params = new URLSearchParams({ offset: String(offset), timeout: '0', allowed_updates: JSON.stringify(['message', 'callback_query']) });
    const res = await fetchImpl(`https://api.telegram.org/bot${token}/getUpdates?${params}`, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) {
      log(`commands: Telegram getUpdates returned HTTP ${res.status}`);
      return { offset, handled: 0, feedback: [] };
    }
    const body = await res.json();
    updates = Array.isArray(body.result) ? body.result : [];
  } catch (err) {
    log(`commands: getUpdates failed (${err.name})`);
    return { offset, handled: 0, feedback: [] };
  }
  let next = offset;
  let handled = 0;
  const feedback = [];
  for (const u of updates) {
    if (Number.isInteger(u.update_id)) next = Math.max(next, u.update_id + 1);
    const cq = u.callback_query;
    if (cq) {
      if (String(cq.message?.chat?.id) !== String(chatId) || feedback.length >= MAX_FEEDBACK_PER_RUN) continue;
      const m = /^fb:([un]):([0-9a-f]{10})$/.exec(String(cq.data || ''));
      if (!m) continue;
      feedback.push({ verdict: m[1], id: m[2] });
      await telegramCall(fetchImpl, token, 'editMessageReplyMarkup', {
        chat_id: cq.message.chat.id, message_id: cq.message.message_id,
        reply_markup: { inline_keyboard: [[{ text: m[1] === 'n' ? 'Marked as noise' : 'Marked as useful', callback_data: 'fb:done' }]] }
      });
      /* Usually too old to answer by the next poll; harmless if Telegram refuses. */
      await telegramCall(fetchImpl, token, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'Recorded' });
      continue;
    }
    const m = u.message;
    if (!m || typeof m.text !== 'string' || !m.text.startsWith('/')) continue;
    if (String(m.chat?.id) !== String(chatId)) continue;
    if (handled >= MAX_REPLIES_PER_RUN) continue;
    await send(String(await answerCommand(m.text, latest, ctx)).slice(0, 3900));
    handled++;
  }
  return { offset: next, handled, feedback };
}

async function telegramCall(fetchImpl, token, method, payload) {
  try {
    const res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(10000)
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Registers the command menu once (Telegram shows it when "/" is typed). Returns true on success. */
export async function registerCommands({ token, fetchImpl = globalThis.fetch }) {
  try {
    const res = await fetchImpl(`https://api.telegram.org/bot${token}/setMyCommands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commands: [
        { command: 'status', description: 'Data age, sources, alert count' },
        { command: 'alerts', description: 'Active alerts in your zones' },
        { command: 'dams', description: 'Reservoir levels, inflow, outflow' },
        { command: 'rain', description: 'Wettest districts, next 3 days' },
        { command: 'digest', description: 'Morning digest, now' },
        { command: 'review', description: 'Alert review, last 7 days' },
        { command: 'brief', description: 'Latest weekly disaster brief' },
        { command: 'sitrep', description: 'AI situation brief from current data' },
        { command: 'mute', description: 'Pause a kind of alert: /mute rain 7' },
        { command: 'muted', description: 'List muted alert kinds' },
        { command: 'help', description: 'List commands' }
      ] }),
      signal: AbortSignal.timeout(15000)
    });
    return res.ok;
  } catch {
    return false;
  }
}
