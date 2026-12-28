import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { bridge, dollar } from '../../team/bridge.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
/* The body is the one dollar-quoted literal of a statement. */
const quoted = (sql) => /(\$osi\d*\$)([\s\S]*?)\1/.exec(sql)?.[2];

test('a body is dollar-quoted with a tag it cannot close', () => {
  for (const body of ["it's $$ here", "'; drop table public.team_ledger; --", '$osi$; select 1; $osi$', 'ends in $osi', 'a $osi1$ b $osi$ c', 'back\\slash']) {
    const literal = dollar(body);
    const tag = /^\$osi\d*\$/.exec(literal)[0];
    assert.ok(literal.endsWith(tag), body);
    /* The first place the tag shows up after the opening one must be the closing one. */
    assert.equal(literal.indexOf(tag, tag.length), literal.length - tag.length, body);
    assert.equal(literal.slice(tag.length, -tag.length), body);
  }
});

test('send inserts one message and refuses what the table would not hold', () => {
  const body = "Owner's note: $osi$ ); drop table x; --";
  const sql = bridge(['send', 'claude:n1', 'antigravity', 'task', '--area', 'office', '--ref', 'eb929eb', body]);
  assert.match(sql, /^insert into public\.agent_messages\(sender,recipient,kind,area,ref,body\)/);
  assert.match(sql, /values \('claude:n1','antigravity','task','office','eb929eb',\$osi1\$/);
  assert.match(sql, /returning id;$/);
  assert.equal(/\$osi1\$([\s\S]*)\$osi1\$/.exec(sql)[1], body);
  assert.match(bridge(['send', 'owner', 'claude', 'task', 'do', 'it']), /'owner','claude','task',null,null,\$osi\$do it\$osi\$/);
  const send = (...a) => () => bridge(['send', ...a]);
  assert.throws(send('claude', 'antigravity', 'order', 'x'), /kind/);
  assert.throws(send("claude'--", 'antigravity', 'note', 'x'), /sender/);
  assert.throws(send('claude', 'everyone', 'note', 'x'), /recipient/);
  assert.throws(send('claude', 'antigravity', 'note', '--area', 'lead', 'x'), /area/);
  assert.throws(send('claude', 'antigravity', 'note', '--ref', "a'b", 'x'), /ref/);
  assert.throws(send('claude', 'antigravity', 'note'), /body/);
  assert.throws(send('claude', 'antigravity', 'note', 'x'.repeat(2001)), /2000/);
  assert.throws(send('claude', 'antigravity', 'note', 'a\0b'), /body/);
  assert.ok(send('claude', 'antigravity', 'note', '🌀'.repeat(2000))());
});

test('a body can come from a file, so untrusted text never passes through a shell', () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'osi-bridge-')), 'body.txt');
  writeFileSync(file, '$(rm -rf /) `x` "y"\nsecond line\n');
  assert.equal(quoted(bridge(['send', 'antigravity:a1', 'claude', 'result', '--file', file])), '$(rm -rf /) `x` "y"\nsecond line');
});

test('inbox reads one side, whichever run asks, and only what is unfinished', () => {
  const sql = bridge(['inbox', 'claude:watch-2']);
  assert.match(sql, /split_part\(recipient, ':', 1\) = 'claude'/);
  assert.match(sql, /status in \('open','taken'\)/);
  assert.throws(() => bridge(['inbox', "x' or '1'='1"]), /who/);
});

test('take, reply and done only change a message addressed to that side', () => {
  const take = bridge(['take', '7', 'antigravity:a1']);
  assert.match(take, /set status = 'taken', taken_by = 'antigravity:a1'/);
  assert.match(take, /id = 7 and split_part\(recipient, ':', 1\) = 'antigravity'/);
  assert.match(take, /status = 'open' or \(status = 'taken' and taken_at < now\(\) - interval '6 hours'\)/);

  const reply = bridge(['reply', '7', 'claude:n1', 'result', "shipped, it's green"]);
  assert.match(reply, /^with m as \(update public\.agent_messages set status = 'done'/);
  assert.match(reply, /split_part\(recipient, ':', 1\) = 'claude'/);
  assert.match(reply, /status = 'open' or \(status = 'taken' and taken_by = 'claude:n1'\)/);
  assert.match(reply, /select 'claude:n1', m\.sender, 'result', m\.area, m\.ref, \$osi\$shipped, it's green\$osi\$, m\.id from m returning id;$/);
  assert.match(bridge(['reply', '7', 'claude', 'answer', '--status', 'declined', 'no']), /set status = 'declined'/);
  assert.throws(() => bridge(['reply', '7', 'claude', 'answer', '--status', 'open', 'no']), /status/);
  assert.throws(() => bridge(['reply', '7;', 'claude', 'answer', 'no']), /id/);

  assert.match(bridge(['done', '9', 'claude']), /set status = 'done' where id = 9 and split_part/);
});

test('done leaves a message another run has taken', () => {
  assert.match(bridge(['done', '9', 'claude:n2']), /and \(status = 'open' or \(status = 'taken' and taken_by = 'claude:n2'\)\) returning id;$/);
});

test('a flooded inbox still shows the newest messages and counts the hidden ones', () => {
  const sql = bridge(['inbox', 'claude']);
  assert.match(sql, /row_number\(\) over \(order by id\) as oldest/);
  assert.match(sql, /row_number\(\) over \(order by id desc\) as newest/);
  assert.match(sql, /greatest\(count\(\*\) over \(\) - 30, 0\) as hidden/);
  assert.match(sql, /where oldest <= 15 or newest <= 15 order by id;$/);
});

test('relay writes two fixed board rows, with nothing but the message number and text from outside', () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'osi-relay-')), 'note.txt');
  writeFileSync(file, "built the tower\r\nit's $osi$ '); drop table public.team_ledger; --\u2028\u0007 done");
  const sql = bridge(['relay', '12', '--file', file]);
  assert.match(sql, /^insert into public\.office_docs\(collection,id,data\) values/);
  assert.match(sql, /\('agents', 'ag1', jsonb_build_object\('status', 'reported', 'doing', 'bridge note', 'say', \$osi1\$/);
  assert.match(sql, /\('log', 'ag1-12', jsonb_build_object\('agent', 'ag1',/);
  assert.match(sql, /'text', 'Antigravity: ' \|\| \$osi1\$[\s\S]*\$osi1\$::text\)/);
  assert.match(sql, /on conflict \(collection,id\) do update set data = public\.office_docs\.data \|\| excluded\.data, updated_at = now\(\);$/);
  const said = [...sql.matchAll(/\$osi1\$([\s\S]*?)\$osi1\$::text/g)].map((m) => m[1]);
  assert.deepEqual(said, Array(2).fill("built the tower it's $osi$ '); drop table public.team_ledger; -- done"));

  writeFileSync(file, '🌀'.repeat(500));
  assert.equal([...quoted(bridge(['relay', '12', '--file', file]))].length, 200);
  assert.throws(() => bridge(['relay', "12'", '--file', file]), /id/);
  assert.throws(() => bridge(['relay', '12', 'typed', 'text']), /file/);
  assert.throws(() => bridge(['relay', '12', '--file', file, '--ref', 'x']), /file/);
});

test('claim and release name the holder as side:run', () => {
  assert.equal(bridge(['claim', 'office', 'claude', 'night-1']), "select private.agent_claim('office', 'claude:night-1', 'night-1', 120);");
  assert.equal(bridge(['claim', 'hq', 'antigravity:a1', 'a1', '45']), "select private.agent_claim('hq', 'antigravity:a1', 'a1', 45);");
  assert.equal(bridge(['release', 'hq', 'antigravity', 'a1']), "delete from public.agent_claims where area = 'hq' and holder = 'antigravity:a1' returning area;");
  assert.match(bridge(['claims']), /from public\.agent_claims where expires_at > now\(\)/);
  assert.throws(() => bridge(['claim', 'office/campus', 'claude', 'n1']), /area/);
  assert.throws(() => bridge(['claim', 'office', 'owner', 'n1']), /holder/);
  assert.throws(() => bridge(['claim', 'office', 'claude:n2', 'n1']), /holder/);
  assert.throws(() => bridge(['claim', 'office', 'claude', "n'1"]), /run/);
  for (const minutes of ['0', '721', '1.5', 'x']) assert.throws(() => bridge(['claim', 'office', 'claude', 'n1', minutes]), /minutes/);
});

test('release-run frees every claim of one run and no other', () => {
  assert.equal(bridge(['release-run', 'claude', 'night-2026-12-28']), "delete from public.agent_claims where holder = 'claude:night-2026-12-28' returning area;");
  assert.equal(bridge(['release-run', 'antigravity', 'a1']), "delete from public.agent_claims where holder = 'antigravity:a1' returning area;");
  for (const side of ['owner', 'claude:n1', "claude' or '1'='1", undefined]) assert.throws(() => bridge(['release-run', side, 'n1']), /side/);
  for (const run of ["n1' or '1'='1", 'a b', 'x'.repeat(61), undefined]) assert.throws(() => bridge(['release-run', 'claude', run]), /run/);
});

test('takeover moves an area only from the named night run to another Claude run', () => {
  assert.equal(bridge(['takeover', 'alerts', 'night-2026-12-27', 'watch-2']),
    "delete from public.agent_claims where area = 'alerts' and holder = 'claude:night-2026-12-27';\nselect private.agent_claim('alerts', 'claude:watch-2', 'watch-2', 120);");
  assert.match(bridge(['takeover', 'alerts', 'night-2026-12-27b', 'watch-2']), /holder = 'claude:night-2026-12-27b';/);
  const takeover = (...a) => () => bridge(['takeover', ...a]);
  for (const from of ['night-1', 'night-1;x', 'night-$(x)', 'night-2026-12-28-extra', 'night-2026-12-28bb', 'night-2026-12-28B', 'night-2026-12-28\n']) assert.throws(takeover('alerts', from, 'watch-2'), /from-run/);
  assert.throws(takeover('lead', 'night-2026-12-27', 'watch-2'), /area/);
  assert.throws(takeover("alerts' or '1'='1", 'night-2026-12-27', 'watch-2'), /area/);
  assert.throws(takeover('alerts', 'watch-1', 'watch-2'), /from-run/);
  assert.throws(takeover('alerts', "night-2026-12-27' or '1'='1", 'watch-2'), /from-run/);
  assert.throws(takeover('alerts', undefined, 'watch-2'), /from-run/);
  assert.throws(takeover('alerts', 'night-2026-12-27', 'night-2026-12-27'), /differ/);
  assert.throws(takeover('alerts', 'night-2026-12-27', "watch'2"), /run/);
  assert.throws(takeover('alerts', 'night-2026-12-27'), /run/);
});

test('pipeline.mjs prints the bridge SQL', () => {
  const out = execFileSync(process.execPath, [path.join(ROOT, 'team/pipeline.mjs'), 'bridge', 'claim', 'office', 'claude', 'n1'], { encoding: 'utf8' });
  assert.equal(out.trim(), "select private.agent_claim('office', 'claude:n1', 'n1', 120);");
});

test('the migration closes both tables to the API roles', () => {
  const sql = readFileSync(path.join(ROOT, 'supabase/bridge.sql'), 'utf8');
  for (const table of ['agent_messages', 'agent_claims']) {
    assert.match(sql, new RegExp(`alter table public\\.${table} enable row level security;`));
    assert.match(sql, new RegExp(`revoke all on [^;]*public\\.${table}[^;]* from public, anon, authenticated;`));
  }
  assert.doesNotMatch(sql, /create policy/);
  assert.doesNotMatch(sql, /grant [^;]* to [^;]*(anon|authenticated)/);
  assert.match(sql, /taken_by text check \(taken_by ~ '\^\(claude\|antigravity\)\(:\[A-Za-z0-9\._-\]\{1,60\}\)\?\$'\)/);
  assert.match(sql, /revoke all on function private\.agent_claim\([^)]*\) from public, anon, authenticated;/);
});
