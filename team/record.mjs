/**
 * The night's record (RUNBOOK.md, steps 9 and 9c): written as things happen, and rebuilt from
 * commits and board rows when a run ends before it could. Each function returns SQL for the
 * private board and ledger; nothing here talks to the database.
 */
const NIGHT = /^night-(\d{4}-\d{2}-\d{2})[a-z]?$/;
const STALE_MS = 90 * 60_000;
/* A night is over within this; later commits belong to the day. */
const NIGHT_MS = 4 * 3600_000;
const HISTORY = 30;

export const quote = (s) => String(s).replace(/'/g, "''");
const NOW = `to_char(now() at time zone 'utc','YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
const utc = (column) => `to_char(${column} at time zone 'utc','YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
const json = (value) => `'${quote(JSON.stringify(value))}'::jsonb`;
const short = (sha) => sha.slice(0, 7);
const list = (values) => values.map((v) => `'${quote(v)}'`).join(', ');

/* Edits the named items inside the stored row, so a concurrent edit of another item survives.
   `add` holds items the ledger may not have yet: a fix for tonight's own finding. */
function ledgerSql({ ids, set, only, add = [] }) {
  const match = `e->>'id' in (${list(ids)})${only ? ` and e->>'s' = '${only}'` : ''}`;
  const appended = add.length
    ? `\n  || coalesce((select jsonb_agg(a) from jsonb_array_elements(${json(add)}) a
    where not exists (select 1 from jsonb_array_elements(data->'issues') o where o->>'id' = a->>'id')), '[]'::jsonb)`
    : '';
  return `update public.team_ledger set data = jsonb_set(data, '{issues}',
  coalesce((select jsonb_agg(case when ${match} then (e - 'p' - 'why') || ${json(set)} else e end order by n)
    from jsonb_array_elements(data->'issues') with ordinality x(e,n)), '[]'::jsonb)${appended}), updated_at = now() where id = 'ledger';`;
}

export function shippedSql({ run, sha, subject, ids, add = [], reverted = false }) {
  const verb = reverted ? 'reverted' : 'shipped';
  const id = `chair-${reverted ? 'reverted-' : ''}${run}-${short(sha)}`;
  const data = { agent: 'chair', run, sha, ids, ...(reverted && { reverted: true }), text: `Vikram: ${verb} ${short(sha)} (${subject})` };
  const mine = `data->>'run' = '${quote(run)}'`;
  /* The run's commits no line says were reverted, by it or by anyone. */
  const count = `(select count(distinct s.data->>'sha') from public.office_docs s where s.collection='log' and s.data->>'run' = '${quote(run)}' and s.data ? 'sha' and not s.data ? 'reverted'
    and not exists (select 1 from public.office_docs r where r.collection='log' and r.data ? 'reverted' and r.data->>'sha' = s.data->>'sha'))`;
  const since = `case when ${mine} then data->>'since' when data->>'text' like 'Nightly run started%' then ${utc('updated_at')} end`;
  /* A revert of another run's commit is no news about this run: its phase stays. */
  const own = reverted
    ? ` and ${mine} and exists (select 1 from public.office_docs s where s.collection='log' and s.data->>'run' = '${quote(run)}' and s.data ? 'sha' and not s.data ? 'reverted')`
    : '';
  return [
    ids.length && ledgerSql({ ids, add, set: reverted ? { s: 'regressed' } : { s: 'fixed', fx: short(sha) } }),
    `insert into public.office_docs(collection,id,data) values ('log','${quote(id)}', ${json(data)} || jsonb_build_object('at', ${NOW}))
on conflict (collection,id) do update set data = public.office_docs.data || jsonb_build_object('ids',
  (select coalesce(jsonb_agg(distinct v), '[]'::jsonb) from jsonb_array_elements((public.office_docs.data->'ids') || (excluded.data->'ids')) v)), updated_at = now();`,
    `update public.office_docs set data = jsonb_build_object('text', 'Shipped ' || ${count} || '; verifying', 'run', '${quote(run)}', 'since', ${since}), updated_at = now() where collection='meta' and id='phase'${own};`
  ].filter(Boolean).join('\n');
}

const minutesId = (run) => `chair-minutes-${run}`;
const rows = (board, collection) => board.filter((r) => r.collection === collection);

function hasMinutes(board, run) {
  /* Minutes written by hand name the run; a later run of the same day has a letter after it. */
  const named = new RegExp(`minutes ${run.replace(/\./g, '\\.')}(?![\\w-])`);
  return rows(board, 'log').some((r) => r.id === minutesId(run) || named.test(r.data?.text || ''));
}

/* The night run whose record was never finished, else null. A night posts its phase rarely, so any
   line it or its agents wrote lately also means it is alive. */
export function unfinished(board, now = Date.now()) {
  const phase = rows(board, 'meta').find((r) => r.id === 'phase');
  const text = String(phase?.data?.text || '');
  const stale = (at) => now - Date.parse(at) > STALE_MS;
  const live = (r) => !['watch', 'wrapup'].includes(r.data?.kind);
  if (!/^(Nightly run started|Shipped)/.test(text) || !stale(phase.updated_at)) return null;
  if (rows(board, 'log').some((r) => live(r) && !stale(r.updated_at))) return null;
  const run = String(phase.data.run || /night-[\w-]+/.exec(text)?.[0] || '');
  return NIGHT.test(run) && !hasMinutes(board, run) ? run : null;
}

/* When the run began, from whichever record of it is left. */
export function startOf(board, run) {
  const meta = rows(board, 'meta');
  const phase = meta.find((r) => r.id === 'phase');
  return rows(board, 'log').find((r) => r.id === minutesId(run))?.data.since
    || (phase?.data.run === run && phase.data.since)
    || (String(phase?.data.text).startsWith(`Nightly run started (${run})`) && phase.updated_at)
    || meta.find((r) => r.id === `meeting-${run}`)?.data.at
    || null;
}

export function wrapupSql({ run, since, commits, issues, board, by, now = Date.now() }) {
  const day = NIGHT.exec(run)?.[1];
  if (!day) throw new Error('wrapup: the run must be night-YYYY-MM-DD');
  const start = Date.parse(since);
  if (!Number.isFinite(start)) throw new Error('wrapup: when did the run start? give --since <iso time>');

  const lines = rows(board, 'log').map((r) => r.data).filter((d) => d?.sha);
  const others = new Set(lines.filter((d) => d.run !== run).map((d) => d.sha));
  const inWindow = commits.filter((c) => c.at >= start && c.at <= start + NIGHT_MS).sort((a, b) => a.at - b.at);
  const undoes = (c) => /This reverts commit ([0-9a-f]{7,40})/.exec(c.body || '')?.[1];
  const gone = [...inWindow.map(undoes).filter(Boolean), ...lines.filter((d) => d.reverted).map((d) => d.sha)];
  /* Ship lines say what was this run's. Without one, all that is known is what landed on main. */
  const own = lines.filter((d) => d.run === run && !d.reverted);
  const recorded = own.length > 0;
  const fromLine = (d) => commits.find((c) => c.sha === d.sha) || { sha: d.sha, subject: /\((.*)\)$/.exec(d.text || '')?.[1] || '' };
  const candidates = recorded ? own.map(fromLine) : inWindow.filter((c) => !others.has(c.sha) && !undoes(c));
  const reverted = candidates.filter((c) => gone.some((g) => c.sha.startsWith(g)));
  const shipped = candidates.filter((c) => !reverted.includes(c));

  const names = (i) => i.fixedIn && i.status !== 'regressed' && shipped.some((c) => c.sha.startsWith(i.fixedIn));
  const logged = own.filter((d) => shipped.some((c) => c.sha === d.sha));
  /* A later whole-row save can undo what `shipped` marked. */
  const repair = logged.map((d) => ({ sha: d.sha, ids: (d.ids || []).filter((id) => issues.some((i) => i.id === id && i.status === 'open')) }))
    .filter((d) => d.ids.length);
  const fixed = [...new Set([...issues.filter(names).map((i) => i.id), ...repair.flatMap((d) => d.ids)])];
  const picks = rows(board, 'meta').find((r) => r.id === `meeting-${run}`)?.data.decision || [];

  const counted = recorded ? `${shipped.length} shipped` : `${shipped.length} commits on main in the window`;
  const summary = `${counted}${reverted.length ? `, ${reverted.length} reverted` : ''}`;
  const text = [
    `Vikram: minutes ${run}: ${summary}${shipped.length ? ` (${shipped.map((c) => `${short(c.sha)} ${c.subject}`).join('; ')})` : ''}.`,
    `Fixed in ledger: ${fixed.join(', ') || 'none named'}.`,
    picks.length ? `Picked: ${picks.join('; ')}.` : 'No meeting recorded.',
    'Rebuilt from git, ledger and board.'
  ].join(' ');
  /* kind: these lines must not look like a night run that is still alive (watch run, takeover). */
  const minutes = { agent: 'chair', run, kind: 'wrapup', since: new Date(start).toISOString(), at: new Date(now).toISOString().slice(0, 19) + 'Z', text };
  const stats = { run, at: minutes.at, mode: null, subagents: null, tokens: null, minutes: null,
    ...(recorded ? { shipped: shipped.length, reverted: reverted.length } : { shipped: null, reverted: null, commits: shipped.length }) };
  const phase = { text: `Night ${run.slice('night-'.length)} done: ${summary}`, run, since: minutes.since, kind: 'wrapup' };

  const sql = [
    ...repair.map((d) => ledgerSql({ ids: d.ids, only: 'open', set: { s: 'fixed', fx: short(d.sha) } })),
    `insert into public.office_docs(collection,id,data) values ('log','${quote(minutesId(run))}', ${json(minutes)})
on conflict (collection,id) do update set data = public.office_docs.data || (excluded.data - 'at'), updated_at = now();`,
    by === 'watch' && `insert into public.office_docs(collection,id,data) values ('log','${quote(`chair-finished-${run}`)}', ${json({ agent: 'chair', run, kind: 'wrapup', at: minutes.at, text: `Vikram: watch run finished the record of ${run}, which ended early` })})
on conflict (collection,id) do nothing;`,
    /* A newer night's phase is left alone. */
    `update public.office_docs set data = ${json(phase)}, updated_at = now() where collection='meta' and id='phase' and not (coalesce(data->>'run', substring(data->>'text' from 'night-[0-9a-z-]+'), '') like 'night-%' and coalesce(data->>'run', substring(data->>'text' from 'night-[0-9a-z-]+')) > '${quote(run)}');`,
    /* A run that recorded its real numbers keeps them. */
    `insert into public.office_docs(collection,id,data) values ('meta','runstats', ${json({ latest: stats, history: [stats] })})
on conflict (collection,id) do update set data = public.office_docs.data || jsonb_build_object('latest', excluded.data->'latest', 'history',
  (select jsonb_agg(e order by n) from (select e, n from jsonb_array_elements(coalesce(public.office_docs.data->'history','[]'::jsonb) || (excluded.data->'history')) with ordinality x(e,n) order by n desc limit ${HISTORY}) y)), updated_at = now()
where not coalesce(public.office_docs.data->'history' @> '${quote(JSON.stringify([{ run }]))}', false);`
  ].filter(Boolean).join('\n');
  return { run, shipped, reverted, fixed, repair, sql };
}
