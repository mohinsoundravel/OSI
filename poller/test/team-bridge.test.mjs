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
  assert.match(sql, /revoke all on function private\.agent_claim\([^)]*\) from public, anon, authenticated;/);
});
