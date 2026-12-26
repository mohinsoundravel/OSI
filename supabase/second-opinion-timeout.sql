-- Migration for a database set up with a 90 s wait: the model may now take 100 s, so pg_net waits
-- 150 s. Same function as in second-opinion.sql; create or replace keeps its grants.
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
