-- Run only on a disposable PostgreSQL/Supabase database, as its owner, after the migration.
-- A plain PostgreSQL instance needs roles anon, authenticated and service_role.
-- All fixture records and the generated fake password hash are rolled back.
begin;
set local plpgsql.check_asserts = on;

truncate table qrm_community_private.entries restart identity;
truncate table qrm_community_private.admin_settings;
update qrm_community_private.publish_limit set publish_window = 0, publications = 0;

do $setup_checks$
begin
  assert not has_schema_privilege('anon', 'qrm_community_private', 'usage');
  assert not has_table_privilege('anon', 'qrm_community_private.entries', 'select');
  assert not has_table_privilege('authenticated', 'qrm_community_private.entries', 'insert');
  assert not has_table_privilege('authenticated', 'qrm_community_private.admin_settings', 'select');
  assert not has_function_privilege('anon', 'qrm_community_private.set_admin_password_hash(text)', 'execute');
  assert has_function_privilege('anon', 'public.qrm_community(text,text,text,text,jsonb,text)', 'execute');
  assert has_function_privilege('authenticated', 'public.qrm_community(text,text,text,text,jsonb,text)', 'execute');
  assert not has_function_privilege('service_role', 'public.qrm_community(text,text,text,text,jsonb,text)', 'execute');
  -- Fixed salt/password are fixtures only; the production setup takes an offline bcrypt hash.
  perform qrm_community_private.set_admin_password_hash(
    qrm_community_private.bcrypt('throwaway-test-password', '$2a$12$abcdefghijklmnopqrstuu')
  );
end;
$setup_checks$;

set local role anon;
do $smoke$
declare
  doc jsonb := '{"type":"QRM3","sets":[{"name":"元タイトル","questions":[{"q":"質問","a":"答え"}],"mustQuestions":[{"q":"質問","a":"答え"}],"checkedQuestions":[]}]}'::jsonb;
  r jsonb;
  first_id text;
  last_id text;
  page_2_id text;
  i integer;
begin
  assert public.qrm_community('list')->'entries' = '[]'::jsonb;
  assert public.qrm_community('get','9223372036854775808')->>'ok' = 'false';
  assert public.qrm_community('publish', title => '本体', nickname => 'テスト',
    payload => 'null'::jsonb)->>'ok' = 'false';
  assert public.qrm_community('publish', title => '本体', nickname => 'テスト',
    payload => '[1,2]'::jsonb)->>'ok' = 'false';
  assert public.qrm_community('publish', title => '本体', nickname => 'テスト',
    payload => jsonb_set(doc, '{sets,0,questions,0}', 'null'))->>'ok' = 'false';
  assert public.qrm_community('publish', title => '本体', nickname => 'テスト',
    payload => jsonb_set(doc, '{sets,0,checkedQuestions}', '[{"q":"質問","a":"答え"}]'))->>'ok' = 'false';
  assert public.qrm_community('publish', title => '本体', nickname => 'テスト',
    payload => jsonb_set(doc, '{sets,0,mustQuestions,0,q}', '"別の質問"'))->>'ok' = 'false';
  assert public.qrm_community('publish', title => '本体', nickname => 'テスト',
    payload => doc || '{"savedProfile":"private"}')->>'ok' = 'false';
  assert public.qrm_community('publish', title => '本体', nickname => 'テスト',
    payload => jsonb_set(doc, '{sets,0,questions,0,a}', to_jsonb(repeat('a',2001))))->>'ok' = 'false';
  assert public.qrm_community('publish', title => repeat('あ',81), nickname => 'テスト',
    payload => doc)->>'ok' = 'false';
  assert public.qrm_community('publish', title => '本体', nickname => repeat('あ',33),
    payload => doc)->>'ok' = 'false';

  r := public.qrm_community('publish', title => ' 公開タイトル ', nickname => ' テスト ', payload => doc);
  assert r->>'ok' = 'true';
  assert r#>>'{entry,title}' = '公開タイトル';
  assert r#>>'{entry,nickname}' = 'テスト';
  assert r#>>'{entry,count}' = '1';
  assert (r->'entry') ? 'createdAt';
  assert not ((r->'entry') ? 'payload');
  first_id := r#>>'{entry,id}';

  r := public.qrm_community('get', first_id);
  assert r->>'ok' = 'true';
  assert r#>>'{entry,payload,sets,0,name}' = '公開タイトル';
  assert r#>'{entry,payload,sets,0,checkedQuestions}' = '[]'::jsonb;
  assert r#>>'{entry,payload,sets,0,mustQuestions,0,q}' = '質問';

  for i in 1..30 loop
    r := public.qrm_community('publish', title => '追加 ' || i::text, nickname => 'テスト', payload => doc);
    assert r->>'ok' = 'true';
    last_id := r#>>'{entry,id}';
  end loop;
  r := public.qrm_community('list');
  assert jsonb_array_length(r->'entries') = 30;
  assert r#>>'{entries,0,id}' = last_id;
  assert not ((r#>'{entries,0}') ? 'payload');
  page_2_id := r->>'nextCursor';
  assert page_2_id is not null;
  r := public.qrm_community('list', page_2_id);
  assert jsonb_array_length(r->'entries') = 1;
  assert r#>>'{entries,0,id}' = first_id;
  assert r->>'nextCursor' is null;

  assert public.qrm_community('delete', first_id, admin_password => 'incorrect-test-password')->>'ok' = 'false';
  assert public.qrm_community('get', first_id)->>'ok' = 'true';
  assert public.qrm_community('delete', first_id, admin_password => 'throwaway-test-password')->>'ok' = 'true';
  assert public.qrm_community('get', first_id)->>'ok' = 'false';
end;
$smoke$;
reset role;

-- Seed the shared counters near their limits instead of running many expensive
-- bcrypt operations. Then check a wrong password increments and stays recorded.
update qrm_community_private.admin_settings set
  attempt_window = floor(extract(epoch from clock_timestamp()) / 300)::bigint,
  attempts = 9;
update qrm_community_private.publish_limit set
  publish_window = floor(extract(epoch from clock_timestamp()) / 3600)::bigint,
  publications = 60;

set local role anon;
do $rate_checks$
declare
  id text := public.qrm_community('list') #>> '{entries,0,id}';
  doc jsonb := '{"type":"QRM3","sets":[{"name":"テスト","questions":[{"q":"質問","a":"答え"}],"mustQuestions":[],"checkedQuestions":[]}]}'::jsonb;
begin
  assert public.qrm_community('publish', title => '上限', nickname => 'テスト', payload => doc)->>'ok' = 'false';
  assert public.qrm_community('delete', id, admin_password => 'incorrect-test-password')->>'ok' = 'false';
  assert public.qrm_community('delete', id, admin_password => 'throwaway-test-password')->>'ok' = 'false';
  assert public.qrm_community('get', id)->>'ok' = 'true';
end;
$rate_checks$;
reset role;

do $counter_checks$
begin
  assert (select attempts from qrm_community_private.admin_settings where singleton) = 10;
end;
$counter_checks$;

rollback;
