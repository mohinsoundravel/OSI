import { createHash } from 'node:crypto';
import { SEVERITY_RANK, bySeverityThenCyclone } from './rules.mjs';
import { formatCheck } from './agents/verifier.mjs';

const TELEGRAM_LIMIT = 3900;
/* Leaves room in a digest message for its header line. */
const DIGEST_BODY_LIMIT = TELEGRAM_LIMIT - 60;
const MAX_MESSAGES_PER_RUN = 8;
/* About three hours of 15-minute polls; after that a warning is too stale to keep retrying. */
const MAX_SEND_ATTEMPTS = 12;
/* Bounds the queue while nothing is being sent (dry runs, missing secrets). */
const MAX_HELD_MESSAGES = 100;
const ICON = { critical: '[CRITICAL]', high: '[HIGH]', medium: '[MEDIUM]', low: '[LOW]' };

/**
 * Formats alerts as plain text. No parse_mode is used, so text from feeds can
 * never be interpreted as Telegram markup.
 */
export function formatAlert(a) {
  const lines = [
    `${ICON[a.severity]} ${a.title}`,
    `${a.origin === 'official' ? 'Official' : 'Derived (not an official warning)'} - ${a.source}`
  ];
  if (a.summary) lines.push(a.summary);
  if (a.check) lines.push(formatCheck(a.check));
  if (a.instruction) lines.push(`Advice: ${a.instruction}`);
  if (a.zones?.length) lines.push(`Zones: ${a.zones.join(', ')}`);
  if (a.expires) lines.push(`Valid until: ${new Date(a.expires).toISOString().slice(0, 16).replace('T', ' ')} UTC`);
  if (a.sourceUrl) lines.push(a.sourceUrl);
  return lines.join('\n');
}

const truncate = (s) => (s.length > TELEGRAM_LIMIT ? `${s.slice(0, TELEGRAM_LIMIT - 20)}\n... (truncated)` : s);

/**
 * Packs one line per alert into as few messages as fit the limit. A message carries only the
 * alerts whose lines it holds, so none is marked sent without having been shown.
 */
function buildDigests(alerts) {
  const chunks = [];
  for (const a of alerts) {
    let line = `- ${ICON[a.severity]} ${a.title} (${a.origin})`;
    if (line.length > DIGEST_BODY_LIMIT) line = `${line.slice(0, DIGEST_BODY_LIMIT - 3)}...`;
    const last = chunks.at(-1);
    if (last && last.body.length + 1 + line.length <= DIGEST_BODY_LIMIT) {
      last.body += `\n${line}`;
      last.alerts.push(a);
    } else {
      chunks.push({ body: line, alerts: [a] });
    }
  }
  return chunks.map((c, i) => {
    const part = chunks.length > 1 ? ` ${i + 1}/${chunks.length}` : '';
    return { text: `Monitor digest${part}: ${c.alerts.length} alert(s)\n${c.body}`, alerts: c.alerts };
  });
}

/**
 * Critical and high alerts go out as individual messages; medium (and low, if
 * enabled) are grouped into a digest, split into several messages when long. The
 * per-run cap in flushOutbox prevents a feed glitch from flooding the chat. Each message carries the alerts it covers, so
 * feedback buttons can be attached.
 */
export function buildAlertMessages(alerts, { minSeverity = 'medium' } = {}) {
  const floor = SEVERITY_RANK[minSeverity] ?? 1;
  const eligible = alerts.filter((a) => SEVERITY_RANK[a.severity] >= floor)
    /* Cyclones go first among equals, so a big event cannot leave one as a digest line. */
    .sort(bySeverityThenCyclone);
  const urgent = eligible.filter((a) => SEVERITY_RANK[a.severity] >= SEVERITY_RANK.high);
  const rest = eligible.filter((a) => SEVERITY_RANK[a.severity] < SEVERITY_RANK.high);

  const messages = urgent.slice(0, MAX_MESSAGES_PER_RUN - 1).map((a) => ({ text: truncate(formatAlert(a)), alerts: [a] }));
  const overflow = urgent.slice(MAX_MESSAGES_PER_RUN - 1);
  return [...messages, ...buildDigests([...overflow, ...rest])];
}

export const buildMessages = (alerts, options) => buildAlertMessages(alerts, options).map((m) => m.text);

/** Short id for a message's feedback buttons (Telegram allows 64 bytes of callback data). */
export const feedbackId = (keys) => createHash('sha256').update(keys.join('|')).digest('hex').slice(0, 10);

/** "Useful" / "Noise" buttons under an alert message; taps are read by the next poll. */
export const feedbackKeyboard = (id) => ({
  inline_keyboard: [[{ text: 'Useful', callback_data: `fb:u:${id}` }, { text: 'Noise', callback_data: `fb:n:${id}` }]]
});

export function createNotifier({ token, chatId, dryRun = false, log = () => {}, fetchImpl = globalThis.fetch }) {
  const enabled = Boolean(token && chatId);
  async function deliver(text, { keyboard = null } = {}) {
    if (dryRun || !enabled) {
      log(`notify (${enabled ? 'dry-run' : 'disabled'}): ${text.split('\n')[0]}`);
      return { ok: true };
    }
    try {
      const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true, ...(keyboard ? { reply_markup: keyboard } : {}) }),
        signal: AbortSignal.timeout(15000)
      });
      if (!res.ok) {
        log(`notify: Telegram returned HTTP ${res.status}`);
        const body = res.status === 429 ? await res.json().catch(() => null) : null;
        return { ok: false, status: res.status, retryAfter: Number(body?.parameters?.retry_after) || 0 };
      }
      return { ok: true };
    } catch (err) {
      /* Never log the request URL: it contains the bot token. */
      log(`notify: Telegram request failed (${err.name})`);
      return { ok: false };
    }
  }
  const send = async (text, options) => (await deliver(text, options)).ok;
  /* live: a successful send really reached Telegram. */
  return { enabled, live: enabled && !dryRun, send, deliver };
}

/* Which entry has waited longest for an attempt: the order for holding and for counting failures. */
const byWait = (a, b) => b.rank - a.rank || a.attempts - b.attempts || a.queuedAt - b.queuedAt;

/* Within a severity: cyclones, then the newest warning, so a backlog cannot hold back the latest one.
   Monitor notices (no keys) stay oldest first, so "recovered" never arrives before "degraded".
   A message Telegram refused goes behind its equals, so it cannot keep the slots. */
const bySendOrder = (a, b) => b.rank - a.rank || !!a.refused - !!b.refused || !a.keys.length - !b.keys.length
  || !!b.cyclone - !!a.cyclone || (a.keys.length ? b.queuedAt - a.queuedAt : a.queuedAt - b.queuedAt);

/**
 * Takes out of state.outbox every message that carries an alert no longer active (expired,
 * cancelled or gone from its source), so a late send cannot deliver a warning that has ended.
 * Returns the ended keys, and the still-active keys of those messages, which need a new message.
 * Monitor notices carry no keys and stay.
 */
export function withdrawEnded(state, activeKeys) {
  const ended = [];
  const resend = [];
  state.outbox = state.outbox.filter((e) => {
    if (e.keys.every((k) => activeKeys.has(k))) return true;
    for (const k of e.keys) (activeKeys.has(k) ? resend : ended).push(k);
    return false;
  });
  return { ended, resend };
}

/**
 * Sends the queued messages in state.outbox, most severe first. An entry leaves the
 * queue only when Telegram accepts it or after MAX_SEND_ATTEMPTS. A 429 applies to the
 * whole chat, so it ends this run's sending; any other failure does not stop the rest,
 * so one bad message cannot block them. If nothing gets through, only the first failure
 * counts as an attempt, so an outage cannot use up every entry's attempts at once. A dry run or missing secrets sends nothing and
 * keeps the queue. Returns the accepted, the abandoned and the overflowed entries.
 */
export async function flushOutbox(state, notifier, { now, log = () => {} }) {
  const delivered = [];
  const gaveUp = [];
  if (!notifier.live) {
    const queue = [...state.outbox].sort(byWait);
    for (const e of queue) log(`notify (not sending): ${e.text.split('\n')[0]}`);
    state.outbox = queue.slice(0, MAX_HELD_MESSAGES);
    return { delivered, gaveUp, dropped: queue.slice(MAX_HELD_MESSAGES) };
  }
  const dropped = [];
  if (now < (state.telegramRetryAt || 0)) return { delivered, gaveUp, dropped };
  delete state.telegramRetryAt;
  const failed = [];
  for (const entry of [...state.outbox].sort(bySendOrder).slice(0, MAX_MESSAGES_PER_RUN)) {
    const late = entry.attempts > 0 || entry.queuedAt < now;
    const res = await notifier.deliver(late ? `(delayed) ${entry.text}` : entry.text, { keyboard: entry.keyboard });
    if (res.ok) {
      delivered.push(entry);
    } else {
      entry.failed = true;
      if (res.status === 400) entry.refused = true;
      failed.push(entry);
      if (res.retryAfter) state.telegramRetryAt = now + res.retryAfter * 1000;
      if (res.status === 429) break;
    }
  }
  /* In an outage the one attempt rotates, rather than always falling on the newest entry. */
  const charged = delivered.length || !failed.length ? failed : [...state.outbox].sort(byWait).slice(0, 1);
  for (const entry of charged) {
    entry.attempts += 1;
    if (entry.attempts >= MAX_SEND_ATTEMPTS) {
      gaveUp.push(entry);
      log(`notify: gave up after ${entry.attempts} attempts: ${entry.text.split('\n')[0]}`);
    }
  }
  state.outbox = state.outbox.filter((e) => !delivered.includes(e) && !gaveUp.includes(e));
  return { delivered, gaveUp, dropped };
}

/**
 * Dead-man's switch. Each run pings an external check (e.g. healthchecks.io);
 * if pings stop because the workflow was disabled, GitHub is down or the job
 * keeps crashing, that service alerts independently of this code.
 * Returns a status record (never the URL) so the outcome can be published.
 */
export async function heartbeat(url, { failed = false, body = '', log = () => {}, fetchImpl = globalThis.fetch } = {}) {
  const at = new Date().toISOString();
  if (!url) return { configured: false, ok: false, at, detail: 'HEALTHCHECK_URL secret not set' };
  let target;
  try {
    target = new URL(failed ? `${url.trim().replace(/\/+$/, '')}/fail` : url.trim());
  } catch {
    log('heartbeat: HEALTHCHECK_URL is not a valid URL');
    return { configured: true, ok: false, at, detail: 'HEALTHCHECK_URL is not a valid URL' };
  }
  if (target.protocol !== 'https:') {
    log('heartbeat: refusing non-https URL');
    return { configured: true, ok: false, at, detail: 'HEALTHCHECK_URL must start with https://' };
  }
  try {
    const res = await fetchImpl(target, { method: 'POST', body: body.slice(0, 10000), signal: AbortSignal.timeout(10000) });
    const ok = res.status >= 200 && res.status < 300;
    if (!ok) log(`heartbeat: HTTP ${res.status}`);
    return { configured: true, ok, at, status: res.status, signal: failed ? 'fail' : 'success', host: target.hostname };
  } catch (err) {
    log(`heartbeat: request failed (${err.name})`);
    return { configured: true, ok: false, at, detail: `request failed (${err.name})`, host: target.hostname };
  }
}
