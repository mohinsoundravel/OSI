/**
 * Unshipped work saved in the private database, so a run that dies does not take it along
 * (RUNBOOK.md, "Saved work"). One team_ledger row per item: the office page reads and is streamed
 * office_docs, never this table.
 * No approval is stored: restored work is gated and reviewed again. Nothing here talks to the database.
 */
import { createHash } from 'node:crypto';
import { dollar } from './bridge.mjs';
import { quote } from './record.mjs';

/* The orchestrator retypes the statement through the connector, so this stays small. */
const MAX_PATCH = 40_000;
const STALE_MS = 90 * 60_000;
const ITEM = /^[\w.:/-]{1,160}$/;
const AGENT = /^\w+$/;
const SHA = /^[0-9a-f]{40}$/;

const hash = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const rowId = (item) => {
  if (!ITEM.test(item || '')) throw new Error('item id: letters, digits and . : / _ -');
  return `work-${item}`;
};

export function stashSql({ patch, ...fields }) {
  const id = rowId(fields.item);
  if (!AGENT.test(fields.builder)) throw new Error('builder: an agent id');
  if (Buffer.byteLength(patch) > MAX_PATCH) throw new Error(`patch too big to stash (over ${MAX_PATCH} bytes)`);
  if (/^Binary files |\0/m.test(patch)) throw new Error('a binary change cannot be stashed');
  const pairs = Object.entries({ ...fields, sha256: hash(patch) }).map(([k, v]) => `'${k}', '${quote(v)}'`);
  /* A patch mistyped on the way is not stored: no row comes back. */
  return `insert into public.team_ledger(id,data)
select '${id}', jsonb_build_object(${pairs.join(', ')}, 'patch', p)
from (select ${dollar(patch)}::text as p) x
where encode(sha256(convert_to(p, 'UTF8')), 'hex') = '${hash(patch)}'
on conflict (id) do update set data = excluded.data, updated_at = now() returning id;`;
}

/* Takes the row's data, alone or as the connector returns it. */
export function restored(saved, item) {
  const rows = [saved].flat();
  const row = rows[0]?.data || rows[0];
  rowId(item);
  if (row?.item !== item) throw new Error(`stash.json does not hold ${item}`);
  if (!AGENT.test(row.builder)) throw new Error('stash: unexpected builder');
  if (!SHA.test(row.base)) throw new Error('stash: unexpected base commit');
  if (hash(String(row.patch)) !== row.sha256) throw new Error('stash: the patch does not match its sha256');
  return row;
}

export const dropSql = (items) => `delete from public.team_ledger where id in (${items.map((i) => `'${rowId(i)}'`).join(', ')}) returning id;`;

/* Saved items no run is working on any more: neither the row nor any live log line is recent. */
export function saved(board, now = Date.now()) {
  const recent = (r) => now - Date.parse(r.updated_at) <= STALE_MS;
  if (board.some((r) => r.collection === 'log' && !['watch', 'wrapup'].includes(r.data?.kind) && recent(r))) return [];
  return board.filter((r) => r.collection === 'stash' && !recent(r))
    .map((r) => r.data)
    .filter((d) => ITEM.test(d.item) && /^[\w.-]+$/.test(d.run) && AGENT.test(d.team) && AGENT.test(d.builder))
    .map((d) => `saved: ${d.item} (run ${d.run}, team ${d.team}, built by ${d.builder})`);
}

/* Who built the saved work on an item, from the night check export. */
export const authorOf = (board, item) => board.find((r) => r.collection === 'stash' && r.id === `work-${item}`)?.data?.builder;
