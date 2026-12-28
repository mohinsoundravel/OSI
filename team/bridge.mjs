/**
 * The message and claim channel between the Claude team and other agents (team/BRIDGE.md).
 * Each command returns one SQL statement to run through a Supabase connector: a connector
 * shows only the last result of a batch (takeover sends two, and only the claim's result
 * matters). Nothing here talks to the database. All statements are
 * for the separate osi-bridge project, except relay, which writes to the private board.
 */
import { readFileSync } from 'node:fs';

const KINDS = ['task', 'question', 'answer', 'result', 'handoff', 'note'];
/* Where a reply can leave the message it answers. */
const REPLY_STATUS = ['done', 'declined', 'taken'];
const SIDES = ['claude', 'antigravity'];
const RUN = /^[A-Za-z0-9._-]{1,60}$/;
/* Stricter than RUN: this name is read from the untrusted bridge and then typed into a shell. */
const NIGHT_RUN = /^night-\d{4}-\d{2}-\d{2}[a-z]?$/;
const MAX_BODY = 2000;
const CLAIM_MINUTES = 120;
const MAX_CLAIM_MINUTES = 720;
/* A message taken this long ago belongs to a run that is gone, so its side may take it again. */
const STALE_TAKE = "interval '6 hours'";
/* A flood or a pile of stale rows must not hide what just arrived, so inbox shows both ends. */
const INBOX_END = 15;
const RELAY_CHARS = 200;

/* Bodies are untrusted text. The tag is one that cannot close early, not even together with the
   end of the body, so nothing in it is ever read as SQL. */
export function dollar(text) {
  let tag = '$osi$';
  for (let n = 1; (text + tag).indexOf(tag) !== text.length; n++) tag = `$osi${n}$`;
  return `${tag}${text}${tag}`;
}

/* Everything that goes into a plain '...' literal has passed one of these checks. */
const literal = (value) => (value === undefined ? 'null' : `'${value}'`);
const check = (ok, name, rule) => {
  if (!ok) throw new Error(`${name}: ${rule}`);
};

/* owner, claude, antigravity, or one of the last two with ':<run>'. */
function actor(value, name, sides = [...SIDES, 'owner']) {
  const [side, run, ...rest] = String(value).split(':');
  check(sides.includes(side) && !rest.length && (run === undefined || (side !== 'owner' && RUN.test(run))), name, `${sides.join(', ')}, with :<run> if wanted`);
  return value;
}
const sideOf = (who) => who.split(':')[0];
const addressedTo = (who) => `split_part(recipient, ':', 1) = '${sideOf(who)}'`;
const messageId = (value) => {
  check(/^\d{1,18}$/.test(value), 'id', 'the number inbox shows');
  return value;
};

/* Open, or taken by this very run: another run's work is not this one's to change. */
const mine = (who) => `(status = 'open' or (status = 'taken' and taken_by = '${who}'))`;

/* Leading --flags, then the body as the remaining words or --file <path>. */
function options(args, allowed) {
  const flags = {};
  let i = 0;
  for (; args[i]?.startsWith('--'); i += 2) {
    const name = args[i].slice(2);
    check([...allowed, 'file'].includes(name) && args[i + 1] !== undefined, args[i], 'unknown flag or no value');
    flags[name] = args[i + 1];
  }
  const body = (flags.file ? readFileSync(flags.file, 'utf8') : args.slice(i).join(' ')).trim();
  check(body && !body.includes('\0'), 'body', 'some text, without NUL bytes');
  check([...body].length <= MAX_BODY, 'body', `at most ${MAX_BODY} characters`);
  return { flags, body };
}

/* An area is a team that owns files, so two names can never mean the same file. */
function claimKey(areas, area, holder, run) {
  check(areas.includes(area), 'area', areas.join(', '));
  check(RUN.test(run || ''), 'run', 'letters, digits, dot, dash or underscore');
  const [side] = String(holder).split(':');
  check(SIDES.includes(side) && (holder === side || holder === `${side}:${run}`), 'holder', `${SIDES.join(' or ')}, alone or with the same run`);
  return `${side}:${run}`;
}

const COMMANDS = {
  inbox([who]) {
    actor(who, 'who');
    const columns = 'id, at, sender, recipient, kind, area, ref, status, taken_by, reply_to, body';
    return `select ${columns}, hidden from (select ${columns}, row_number() over (order by id) as oldest, row_number() over (order by id desc) as newest, greatest(count(*) over () - ${2 * INBOX_END}, 0) as hidden from public.agent_messages where ${addressedTo(who)} and status in ('open','taken')) m where oldest <= ${INBOX_END} or newest <= ${INBOX_END} order by id;`;
  },
  send([from, to, kind, ...rest], areas) {
    actor(from, 'sender');
    actor(to, 'recipient');
    check(KINDS.includes(kind), 'kind', KINDS.join(', '));
    const { flags: { area, ref }, body } = options(rest, ['area', 'ref']);
    check(area === undefined || areas.includes(area), 'area', areas.join(', '));
    check(ref === undefined || /^[A-Za-z0-9._:/#-]{1,120}$/.test(ref), 'ref', 'a commit, id or path, no spaces or quotes');
    return `insert into public.agent_messages(sender,recipient,kind,area,ref,body) values (${literal(from)},${literal(to)},${literal(kind)},${literal(area)},${literal(ref)},${dollar(body)}) returning id;`;
  },
  take([id, holder]) {
    actor(holder, 'holder', SIDES);
    return `update public.agent_messages set status = 'taken', taken_by = '${holder}', taken_at = now() where id = ${messageId(id)} and ${addressedTo(holder)} and (status = 'open' or (status = 'taken' and taken_at < now() - ${STALE_TAKE})) returning id, sender, kind, body;`;
  },
  reply([id, from, kind, ...rest]) {
    actor(from, 'sender');
    check(KINDS.includes(kind), 'kind', KINDS.join(', '));
    const { flags: { status = 'done' }, body } = options(rest, ['status']);
    check(REPLY_STATUS.includes(status), 'status', REPLY_STATUS.join(', '));
    const taken = status === 'taken' ? `, taken_by = '${from}', taken_at = now()` : '';
    return `with m as (update public.agent_messages set status = '${status}'${taken} where id = ${messageId(id)} and ${addressedTo(from)} and ${mine(from)} returning id, sender, area, ref)
insert into public.agent_messages(sender,recipient,kind,area,ref,body,reply_to) select '${from}', m.sender, '${kind}', m.area, m.ref, ${dollar(body)}, m.id from m returning id;`;
  },
  /* For an answer, result or note that needs no reply. */
  done([id, who]) {
    actor(who, 'who');
    return `update public.agent_messages set status = 'done' where id = ${messageId(id)} and ${addressedTo(who)} and ${mine(who)} returning id;`;
  },
  /* The one path from the bridge into the private database. Only the message number and one short
     line of text come from outside; the rows, keys and status are fixed here. */
  relay([id, ...rest]) {
    messageId(id);
    check(rest.length === 2 && rest[0] === '--file', 'relay', '<message-id> --file <path>');
    const line = options(rest, []).body.replace(/[\s\p{Cc}]+/gu, ' ');
    const text = `${dollar([...line].slice(0, RELAY_CHARS).join(''))}::text`;
    const now = `to_char(now() at time zone 'utc','YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
    return `insert into public.office_docs(collection,id,data) values
 ('agents', 'ag1', jsonb_build_object('status', 'reported', 'doing', 'bridge note', 'say', ${text}, 'updatedAt', ${now})),
 ('log', 'ag1-${id}', jsonb_build_object('agent', 'ag1', 'at', ${now}, 'text', 'Antigravity: ' || ${text}))
on conflict (collection,id) do update set data = public.office_docs.data || excluded.data, updated_at = now();`;
  },
  claim([area, holder, run, minutes = String(CLAIM_MINUTES)], areas) {
    const key = claimKey(areas, area, holder, run);
    check(/^\d+$/.test(minutes) && Number(minutes) >= 1 && Number(minutes) <= MAX_CLAIM_MINUTES, 'minutes', `1 to ${MAX_CLAIM_MINUTES}`);
    return `select private.agent_claim('${area}', '${key}', '${run}', ${Number(minutes)});`;
  },
  release([area, holder, run], areas) {
    return `delete from public.agent_claims where area = '${area}' and holder = '${claimKey(areas, area, holder, run)}' returning area;`;
  },
  'release-run'([side, run]) {
    check(SIDES.includes(side), 'side', SIDES.join(' or '));
    check(RUN.test(run || ''), 'run', 'letters, digits, dot, dash or underscore');
    return `delete from public.agent_claims where holder = '${side}:${run}' returning area;`;
  },
  /* Claude only. The delete names the exact dead holder, so no one else's claim can go. */
  takeover([area, from, run], areas) {
    check(NIGHT_RUN.test(from || ''), 'from-run', 'night-YYYY-MM-DD, with one letter if wanted');
    check(from !== run, 'from-run', 'must differ from run');
    const claim = COMMANDS.claim([area, 'claude', run], areas);
    return `delete from public.agent_claims where area = '${area}' and holder = 'claude:${from}';\n${claim}`;
  },
  claims() {
    return 'select area, holder, claimed_at, expires_at from public.agent_claims where expires_at > now() order by area;';
  }
};

export function bridge([command, ...args], areas = ['alerts', 'dashboard', 'platform', 'security', 'office', 'hq']) {
  if (!Object.hasOwn(COMMANDS, command || '')) {
    throw new Error('bridge inbox <who> | send <from> <to> <kind> [--area a] [--ref r] (--file f | text) | take <id> <holder> | reply <id> <from> <kind> [--status done|declined|taken] (--file f | text) | done <id> <who> | relay <id> --file f | claim <area> <holder> <run> [minutes] | release <area> <holder> <run> | release-run <side> <run> | takeover <area> <from-run> <run> | claims');
  }
  return COMMANDS[command](args, areas);
}
