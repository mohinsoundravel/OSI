-- Lets the nightly session ask the `second-opinion` Edge Function (another model family) about a
-- shipped change, using SQL only. The session names two commits and the function fetches their diff
-- from GitHub. The Gemini key lives in the function's secrets, never in the database.
-- Requests are signed with a random Vault secret that nobody needs to read or copy.
create extension if not exists pg_net with schema extensions;

select vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'second_opinion_hmac')
where not exists (select 1 from vault.secrets where name = 'second_opinion_hmac');

-- The function asks this to check a signature. Only the service role may call it.
create or replace function public.second_opinion_verify(ts bigint, body_sha256 text, sig text) returns boolean
  language sql stable security definer set search_path = '' as $$
  select coalesce((
    select abs(extract(epoch from now()) - ts) <= 300
       and sig = encode(extensions.hmac(convert_to(ts || '.' || body_sha256, 'UTF8'), convert_to(v.decrypted_secret, 'UTF8'), 'sha256'), 'hex')
    from vault.decrypted_secrets v where v.name = 'second_opinion_hmac'
  ), false);
$$;
revoke all on function public.second_opinion_verify(bigint, text, text) from public, anon, authenticated;
grant execute on function public.second_opinion_verify(bigint, text, text) to service_role;

-- Helpers for the session, outside the schemas the API exposes.
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

-- Queues the request and returns its id, or null when it cannot be sent.
-- pg_net sends after this statement commits, so read the answer in a later one.
create or replace function private.second_opinion_ask(sha text, base text, intent text default '') returns bigint
  language plpgsql set search_path = '' as $$
declare
  payload jsonb := jsonb_build_object('sha', sha, 'base', base, 'intent', coalesce(intent, ''));
  ts bigint := floor(extract(epoch from now()));
  secret text;
begin
  select v.decrypted_secret into secret from vault.decrypted_secrets v where v.name = 'second_opinion_hmac';
  if secret is null or coalesce(sha, '') !~ '^[0-9a-f]{40}$' or coalesce(base, '') !~ '^[0-9a-f]{40}$' or coalesce(length(intent), 0) > 4000 then
    return null;
  end if;
  return net.http_post(
    url := 'https://dyklaljuissqkduwhksf.supabase.co/functions/v1/second-opinion',
    body := payload,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-so-ts', ts::text,
      -- pg_net sends exactly payload::text, so that is what gets signed.
      'x-so-sig', encode(extensions.hmac(
        convert_to(ts || '.' || encode(extensions.digest(convert_to(payload::text, 'UTF8'), 'sha256'), 'hex'), 'UTF8'),
        convert_to(secret, 'UTF8'), 'sha256'), 'hex')),
    timeout_milliseconds := 150000);
end;
$$;

-- {"verdict": "approve" | "reject" | "none" | "pending", "reasons": [...]}
create or replace function private.second_opinion_read(request_id bigint) returns jsonb
  language plpgsql set search_path = '' as $$
declare
  r record;
  answer jsonb;
begin
  if request_id is null then
    return jsonb_build_object('verdict', 'none', 'reasons', jsonb_build_array('not sent: not set up, or bad sha or intent'));
  end if;
  select h.status_code, h.content, h.error_msg into r from net._http_response h where h.id = request_id;
  if not found then
    return jsonb_build_object('verdict', 'pending', 'reasons', jsonb_build_array());
  end if;
  begin
    answer := r.content::jsonb;
  exception when others then
    answer := null;
  end;
  if r.status_code = 200 and answer->>'verdict' in ('approve', 'reject') then
    return answer;
  end if;
  return jsonb_build_object('verdict', 'none', 'reasons',
    coalesce(answer->'reasons', jsonb_build_array(coalesce(r.error_msg, 'HTTP ' || r.status_code, 'no response'))));
end;
$$;
revoke all on function private.second_opinion_ask(text, text, text), private.second_opinion_read(bigint) from public;
