-- Additive migration: run once in the SAME Supabase project as the quiz transfer RPC.
-- This uses its own private schema; it does not change transfer tables, codes or policies.
-- Run as the project's database owner in the SQL Editor, not via the browser's anon key.
--
-- Enable deletion after migration. Generate a bcrypt $2a$ verifier at cost 12 OFFLINE:
--   python -m pip install bcrypt
--   python -c "import bcrypt,getpass; p=getpass.getpass('Admin password: ').encode('utf-8'); assert 10 <= len(p) <= 72 and b'\\x00' not in p, 'Use 10–72 UTF-8 bytes and no NUL'; print(bcrypt.hashpw(p,bcrypt.gensalt(rounds=12,prefix=b'2a')).decode('ascii'))"
-- Then paste ONLY the resulting hash, not the password, into the owner's SQL Editor:
--   select qrm_community_private.set_admin_password_hash('$2a$12$...');
-- Run the same command with a new hash to rotate it and clear failed delete attempts.
-- Keep the schema out of the project's exposed API schemas. The only public API is
-- public.qrm_community. Do not enable logging of its request bodies/parameter values.

begin;

create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create schema if not exists qrm_community_private;
revoke all on schema qrm_community_private from public, anon, authenticated, service_role;

create table if not exists qrm_community_private.entries (
  seq_no bigint generated always as identity primary key,
  title text not null check (pg_catalog.char_length(title) between 1 and 80),
  nickname text not null check (pg_catalog.char_length(nickname) between 1 and 32),
  question_count integer not null check (question_count between 1 and 200),
  payload jsonb not null check (pg_catalog.octet_length(payload::text) <= 131072),
  created_at timestamptz not null default pg_catalog.clock_timestamp()
);

create table if not exists qrm_community_private.admin_settings (
  singleton boolean primary key check (singleton),
  verifier text not null check (verifier ~ '^[$]2a[$]12[$][./A-Za-z0-9]{53}$'),
  attempt_window bigint not null default 0,
  attempts integer not null default 0 check (attempts between 0 and 10)
);

create table if not exists qrm_community_private.publish_limit (
  singleton boolean primary key check (singleton),
  publish_window bigint not null default 0,
  publications integer not null default 0 check (publications between 0 and 60)
);

insert into qrm_community_private.publish_limit(singleton) values (true)
on conflict (singleton) do nothing;

alter table qrm_community_private.entries enable row level security;
alter table qrm_community_private.admin_settings enable row level security;
alter table qrm_community_private.publish_limit enable row level security;

revoke all on table qrm_community_private.entries, qrm_community_private.admin_settings,
  qrm_community_private.publish_limit from public, anon, authenticated, service_role;
revoke all on sequence qrm_community_private.entries_seq_no_seq
  from public, anon, authenticated, service_role;

-- If pgcrypto was preinstalled in a different schema, use its actual qualified name
-- without adding the extension schema to any SECURITY DEFINER function search_path.
do $install$
declare
  v_crypto_schema text;
begin
  select n.nspname into strict v_crypto_schema
  from pg_catalog.pg_extension as e
  join pg_catalog.pg_namespace as n on n.oid = e.extnamespace
  where e.extname = 'pgcrypto';

  execute pg_catalog.format($ddl$
    create or replace function qrm_community_private.bcrypt(text, text)
    returns text language sql strict set search_path = ''
    as $body$ select %I.crypt($1, $2) $body$
  $ddl$, v_crypto_schema);
end;
$install$;

revoke all on function qrm_community_private.bcrypt(text, text)
  from public, anon, authenticated, service_role;

create or replace function qrm_community_private.set_admin_password_hash(new_hash text)
returns void language plpgsql set search_path = ''
as $setup$
begin
  if new_hash is null or new_hash !~ '^[$]2a[$]12[$][./A-Za-z0-9]{53}$' then
    raise exception 'Expected a bcrypt $2a$ hash at cost 12';
  end if;

  -- An invoker function, also unexecutable by API roles. Only the owner can update the row.
  insert into qrm_community_private.admin_settings (singleton, verifier)
  values (true, new_hash)
  on conflict (singleton) do update
  set verifier = excluded.verifier, attempt_window = 0, attempts = 0;
end;
$setup$;

revoke all on function qrm_community_private.set_admin_password_hash(text)
  from public, anon, authenticated, service_role;

create or replace function public.qrm_community(
  operation text,
  entry_id text default null,
  title text default null,
  nickname text default null,
  payload jsonb default null,
  admin_password text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $community$
declare
  v_operation text := $1;
  v_entry_id text := $2;
  v_title text;
  v_nickname text;
  v_payload jsonb := $5;
  v_password text := $6;
  v_id bigint;
  v_set jsonb;
  v_questions jsonb;
  v_must jsonb;
  v_item jsonb;
  v_entry qrm_community_private.entries%rowtype;
  v_admin qrm_community_private.admin_settings%rowtype;
  v_limit qrm_community_private.publish_limit%rowtype;
  v_window bigint;
  v_entries jsonb;
  v_next text;
  v_question_count integer;
  v_password_hash text;
  v_diff integer := 0;
  i integer;
begin
  if v_operation is null or v_operation not in ('list', 'get', 'publish', 'delete') then
    return pg_catalog.jsonb_build_object('ok', false, 'message', '操作が不正です。');
  end if;

  if v_operation in ('list', 'get', 'delete') then
    if v_operation <> 'list' or v_entry_id is not null then
      -- The public id and pagination cursor are decimal strings, never JS Numbers.
      if v_entry_id is null or v_entry_id !~ '^[1-9][0-9]{0,18}$' then
        return pg_catalog.jsonb_build_object('ok', false, 'message', '公開セットの番号が不正です。');
      end if;
      if v_entry_id::numeric > 9223372036854775807 then
        return pg_catalog.jsonb_build_object('ok', false, 'message', '公開セットの番号が不正です。');
      end if;
      v_id := v_entry_id::bigint;
    end if;
  end if;

  if v_operation = 'list' then
    with candidate as (
      select e.seq_no, e.title, e.nickname, e.question_count, e.created_at
      from qrm_community_private.entries as e
      where v_id is null or e.seq_no < v_id
      order by e.seq_no desc
      limit 31
    ), numbered as (
      select candidate.*, pg_catalog.row_number() over (order by seq_no desc) as rn
      from candidate
    )
    select coalesce(pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object('id', seq_no::text, 'title', numbered.title,
        'nickname', numbered.nickname, 'count', question_count, 'createdAt', created_at)
      order by seq_no desc
    ) filter (where rn <= 30), '[]'::jsonb),
      case when pg_catalog.count(*) > 30 then (pg_catalog.min(seq_no) filter (where rn <= 30))::text end
    into v_entries, v_next
    from numbered;

    return pg_catalog.jsonb_build_object('ok', true, 'entries', v_entries, 'nextCursor', v_next);
  end if;

  if v_operation = 'get' then
    select e.* into v_entry from qrm_community_private.entries as e where e.seq_no = v_id;
    if not found then
      return pg_catalog.jsonb_build_object('ok', false, 'message', '公開セットが見つかりません。');
    end if;
    return pg_catalog.jsonb_build_object('ok', true, 'entry', pg_catalog.jsonb_build_object(
      'id', v_entry.seq_no::text, 'title', v_entry.title, 'nickname', v_entry.nickname,
      'count', v_entry.question_count, 'createdAt', v_entry.created_at, 'payload', v_entry.payload));
  end if;

  if v_operation = 'delete' then
    if v_password is null or pg_catalog.octet_length(v_password) not between 10 and 72 then
      return pg_catalog.jsonb_build_object('ok', false, 'message', '管理者パスワードが違います。');
    end if;

    -- A single locked row bounds concurrent bcrypt work, without trusting spoofable
    -- proxy headers. Return JSON on failure so the counter update is committed.
    select a.* into v_admin from qrm_community_private.admin_settings as a where a.singleton for update;
    if not found then
      return pg_catalog.jsonb_build_object('ok', false, 'message', '管理者パスワードが設定されていません。');
    end if;
    v_window := pg_catalog.floor(extract(epoch from pg_catalog.clock_timestamp()) / 300)::bigint;
    if v_admin.attempt_window <> v_window then
      v_admin.attempts := 0;
    end if;
    if v_admin.attempts >= 10 then
      return pg_catalog.jsonb_build_object('ok', false, 'message', '削除の試行回数が上限です。時間をおいて再試行してください。');
    end if;

    v_password_hash := qrm_community_private.bcrypt(v_password, v_admin.verifier);
    if v_password_hash is null or pg_catalog.octet_length(v_password_hash) <> 60 then
      return pg_catalog.jsonb_build_object('ok', false, 'message', '削除設定を確認してください。');
    end if;
    -- Compare every byte of the fixed-width verifier, without an early prefix match.
    for i in 0..59 loop
      v_diff := v_diff | (
        pg_catalog.get_byte(pg_catalog.convert_to(v_password_hash, 'UTF8'), i) #
        pg_catalog.get_byte(pg_catalog.convert_to(v_admin.verifier, 'UTF8'), i)
      );
    end loop;
    if v_diff <> 0 then
      update qrm_community_private.admin_settings
      set attempt_window = v_window, attempts = v_admin.attempts + 1
      where singleton;
      return pg_catalog.jsonb_build_object('ok', false, 'message', '管理者パスワードが違います。');
    end if;

    update qrm_community_private.admin_settings set attempt_window = v_window, attempts = 0 where singleton;
    delete from qrm_community_private.entries as e where e.seq_no = v_id;
    if not found then
      return pg_catalog.jsonb_build_object('ok', false, 'message', '公開セットが見つかりません。');
    end if;
    return pg_catalog.jsonb_build_object('ok', true);
  end if;

  if pg_catalog.octet_length($3) <= 1024 then
    v_title := pg_catalog.regexp_replace($3, '^[[:space:]]+|[[:space:]]+$', '', 'g');
  end if;
  if pg_catalog.octet_length($4) <= 512 then
    v_nickname := pg_catalog.regexp_replace($4, '^[[:space:]]+|[[:space:]]+$', '', 'g');
  end if;
  if v_title is null or pg_catalog.char_length(v_title) not between 1 and 80 or v_title ~ '[[:cntrl:]]' then
    return pg_catalog.jsonb_build_object('ok', false, 'message', 'セット名は80文字以内で入力してください。');
  end if;
  if v_nickname is null or pg_catalog.char_length(v_nickname) not between 1 and 32 or v_nickname ~ '[[:cntrl:]]' then
    return pg_catalog.jsonb_build_object('ok', false, 'message', 'ニックネームは32文字以内で入力してください。');
  end if;

  if v_payload is null or pg_catalog.octet_length(v_payload::text) > 131072 then
    return pg_catalog.jsonb_build_object('ok', false, 'message', '公開データがないか、容量が上限を超えています。');
  end if;
  if pg_catalog.jsonb_typeof(v_payload) is distinct from 'object' then
    return pg_catalog.jsonb_build_object('ok', false, 'message', '公開データの形式が不正です。');
  end if;
  if v_payload->>'type' is distinct from 'QRM3'
     or pg_catalog.jsonb_typeof(v_payload->'sets') is distinct from 'array'
     or v_payload - array['type', 'sets'] <> '{}'::jsonb then
    return pg_catalog.jsonb_build_object('ok', false, 'message', '公開データの形式が不正です。');
  end if;
  if pg_catalog.jsonb_array_length(v_payload->'sets') <> 1 then
    return pg_catalog.jsonb_build_object('ok', false, 'message', '公開できるのは一度に1セットです。');
  end if;

  v_set := v_payload->'sets'->0;
  if pg_catalog.jsonb_typeof(v_set) is distinct from 'object' then
    return pg_catalog.jsonb_build_object('ok', false, 'message', '公開データの形式が不正です。');
  end if;
  if pg_catalog.jsonb_typeof(v_set->'name') is distinct from 'string'
     or pg_catalog.jsonb_typeof(v_set->'questions') is distinct from 'array'
     or pg_catalog.jsonb_typeof(v_set->'mustQuestions') is distinct from 'array'
     or (v_set->'checkedQuestions') is distinct from '[]'::jsonb
     or v_set - array['name', 'questions', 'mustQuestions', 'checkedQuestions'] <> '{}'::jsonb then
    return pg_catalog.jsonb_build_object('ok', false, 'message', '公開データの形式が不正です。');
  end if;
  v_questions := v_set->'questions';
  v_must := v_set->'mustQuestions';
  v_question_count := pg_catalog.jsonb_array_length(v_questions);
  if v_question_count not between 1 and 200 or pg_catalog.jsonb_array_length(v_must) > v_question_count then
    return pg_catalog.jsonb_build_object('ok', false, 'message', '1セットに公開できる問題は1〜200問です。');
  end if;
  for v_item in
    select x.item from pg_catalog.jsonb_array_elements(v_questions) as x(item)
    union all
    select x.item from pg_catalog.jsonb_array_elements(v_must) as x(item)
  loop
    if pg_catalog.jsonb_typeof(v_item) is distinct from 'object' then
      return pg_catalog.jsonb_build_object('ok', false, 'message', '公開データの形式が不正です。');
    end if;
    if pg_catalog.jsonb_typeof(v_item->'q') is distinct from 'string'
       or pg_catalog.jsonb_typeof(v_item->'a') is distinct from 'string'
       or v_item - array['q', 'a'] <> '{}'::jsonb
       or pg_catalog.char_length(v_item->>'q') > 2000
       or pg_catalog.char_length(v_item->>'a') > 2000
       or (v_item->>'q') !~ '[^[:space:]]'
       or (v_item->>'a') !~ '[^[:space:]]' then
      return pg_catalog.jsonb_build_object('ok', false, 'message', '問題と答えはそれぞれ1〜2000文字で入力してください。');
    end if;
  end loop;

  -- Count duplicates too: the number of identical must items cannot exceed the
  -- number of identical questions. Preserve exact strings and ordering.
  if exists (
    select 1
    from (select x.item, pg_catalog.count(*) as copies
          from pg_catalog.jsonb_array_elements(v_must) as x(item) group by x.item) as m
    left join (select x.item, pg_catalog.count(*) as copies
               from pg_catalog.jsonb_array_elements(v_questions) as x(item) group by x.item) as q
      on q.item = m.item
    where q.copies is null or m.copies > q.copies
  ) then
    return pg_catalog.jsonb_build_object('ok', false, 'message', '必須問題はセット内の問題から指定してください。');
  end if;

  -- Construct a public-only snapshot and make the visible title authoritative.
  v_payload := pg_catalog.jsonb_build_object('type', 'QRM3', 'sets', pg_catalog.jsonb_build_array(
    pg_catalog.jsonb_build_object('name', v_title, 'questions', v_questions,
      'mustQuestions', v_must, 'checkedQuestions', '[]'::jsonb)));
  if pg_catalog.octet_length(v_payload::text) > 131072 then
    return pg_catalog.jsonb_build_object('ok', false, 'message', '公開データの容量が上限を超えています。');
  end if;

  -- Serialize only publication, to enforce a hard cumulative storage cap and a
  -- deployment-wide hourly cap without retaining IPs or per-user tracking data.
  select l.* into strict v_limit from qrm_community_private.publish_limit as l where l.singleton for update;
  v_window := pg_catalog.floor(extract(epoch from pg_catalog.clock_timestamp()) / 3600)::bigint;
  if v_limit.publish_window <> v_window then
    v_limit.publications := 0;
  end if;
  if v_limit.publications >= 60 then
    return pg_catalog.jsonb_build_object('ok', false, 'message', '公開の上限に達しました。時間をおいて再試行してください。');
  end if;
  if (select pg_catalog.count(*) from qrm_community_private.entries) >= 500 then
    return pg_catalog.jsonb_build_object('ok', false, 'message', '公開セットの保存上限に達しました。');
  end if;
  update qrm_community_private.publish_limit
  set publish_window = v_window, publications = v_limit.publications + 1
  where singleton;
  insert into qrm_community_private.entries (title, nickname, question_count, payload)
  values (v_title, v_nickname, v_question_count, v_payload)
  returning * into v_entry;
  return pg_catalog.jsonb_build_object('ok', true, 'entry', pg_catalog.jsonb_build_object(
    'id', v_entry.seq_no::text, 'title', v_entry.title, 'nickname', v_entry.nickname,
    'count', v_entry.question_count, 'createdAt', v_entry.created_at));
end;
$community$;

revoke all on function public.qrm_community(text, text, text, text, jsonb, text)
  from public, anon, authenticated, service_role;
grant execute on function public.qrm_community(text, text, text, text, jsonb, text)
  to anon, authenticated;

notify pgrst, 'reload schema';
commit;
