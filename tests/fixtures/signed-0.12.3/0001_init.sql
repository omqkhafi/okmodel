-- class: expand
-- name: init

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."notes" (
  "body" text not null,
  "id" integer not null,
  "tenantId" uuid not null,
  constraint "notes_pkey" primary key ("id", "tenantId")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."okm_session_keys" (
  "ikey" bytea not null,
  "kid" text not null,
  "okey" bytea not null,
  constraint "okm_session_keys_pkey" primary key ("kid")
);

-- class: expand
-- kind: create-function
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create function "public"."okm_ctx"() returns jsonb language plpgsql stable security definer set search_path to pg_catalog, pg_temp as $okm$declare
  raw pg_catalog.text;
  v_kid pg_catalog.text;
  v_sig pg_catalog.text;
  v_body pg_catalog.text;
  first_dot pg_catalog.int4;
  second_dot pg_catalog.int4;
  v_ikey pg_catalog.bytea;
  v_okey pg_catalog.bytea;
  v_ctx pg_catalog.jsonb;
  v_ts pg_catalog.float8;
begin
  raw := pg_catalog.current_setting('okm.ctx', true);
  if raw is null or raw OPERATOR(pg_catalog.=) '' then
    return null;
  end if;
  first_dot := pg_catalog.strpos(raw, '.');
  if first_dot OPERATOR(pg_catalog.=) 0 then raise exception 'okm: the session context was refused' using errcode = '42501', detail = 'reason=signature'; end if;
  second_dot := pg_catalog.strpos(pg_catalog.substr(raw, first_dot + 1), '.');
  if second_dot OPERATOR(pg_catalog.=) 0 then raise exception 'okm: the session context was refused' using errcode = '42501', detail = 'reason=signature'; end if;
  second_dot := second_dot + first_dot;
  v_kid := pg_catalog.substr(raw, 1, first_dot - 1);
  v_sig := pg_catalog.substr(raw, first_dot + 1, second_dot - first_dot - 1);
  v_body := pg_catalog.substr(raw, second_dot + 1);
  select k.ikey, k.okey into v_ikey, v_okey from "public".okm_session_keys k where k.kid OPERATOR(pg_catalog.=) v_kid;
  if not found then raise exception 'okm: the session context was refused' using errcode = '42501', detail = 'reason=key'; end if;
  if pg_catalog.encode(
       pg_catalog.sha256(v_okey OPERATOR(pg_catalog.||) pg_catalog.sha256(v_ikey OPERATOR(pg_catalog.||) pg_catalog.convert_to(v_body, 'UTF8'))),
       'hex') OPERATOR(pg_catalog.<>) v_sig then
    raise exception 'okm: the session context was refused' using errcode = '42501', detail = 'reason=signature';
  end if;
  v_ctx := v_body::pg_catalog.jsonb;
  v_ts := (v_ctx OPERATOR(pg_catalog.->>) 'ts')::pg_catalog.float8;
  if v_ts is null
     or pg_catalog.abs(pg_catalog.date_part('epoch', pg_catalog.now()) * 1000 - v_ts) OPERATOR(pg_catalog.>) 30000 then
    raise exception 'okm: the session context was refused' using errcode = '42501', detail = 'reason=stale';
  end if;
  return v_ctx;
end;$okm$;

-- class: expand
-- kind: create-function
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create function "public"."okm_ctx_actor"() returns uuid language plpgsql stable security invoker as $okm$declare
  c pg_catalog.jsonb;
begin
  c := "public".okm_ctx();
  if c is null then
    return null;
  end if;
  return nullif((c OPERATOR(pg_catalog.->) 's') OPERATOR(pg_catalog.->>) 'actor', '')::pg_catalog.uuid;
end;$okm$;

-- class: expand
-- kind: create-function
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create function "public"."okm_ctx_admin"() returns boolean language plpgsql stable security invoker as $okm$declare
  c pg_catalog.jsonb;
begin
  c := "public".okm_ctx();
  if c is null then
    return null;
  end if;
  return nullif((c OPERATOR(pg_catalog.->) 's') OPERATOR(pg_catalog.->>) 'admin', '')::pg_catalog.bool;
end;$okm$;

-- class: expand
-- kind: create-function
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create function "public"."okm_ctx_kind"() returns text language plpgsql stable security invoker as $okm$declare
  c pg_catalog.jsonb;
begin
  c := "public".okm_ctx();
  if c is null then
    return null;
  end if;
  return nullif((c OPERATOR(pg_catalog.->) 's') OPERATOR(pg_catalog.->>) 'kind', '');
end;$okm$;

-- class: expand
-- kind: create-function
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create function "public"."okm_ctx_level"() returns integer language plpgsql stable security invoker as $okm$declare
  c pg_catalog.jsonb;
begin
  c := "public".okm_ctx();
  if c is null then
    return null;
  end if;
  return nullif((c OPERATOR(pg_catalog.->) 's') OPERATOR(pg_catalog.->>) 'level', '')::pg_catalog.int4;
end;$okm$;

-- class: expand
-- kind: create-function
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create function "public"."okm_ctx_scopes"() returns text[] language plpgsql stable security invoker as $okm$declare
  c pg_catalog.jsonb;
  items pg_catalog.jsonb;
begin
  c := "public".okm_ctx();
  if c is null then
    return array[]::pg_catalog.text[];
  end if;
  items := (c OPERATOR(pg_catalog.->) 's') OPERATOR(pg_catalog.->) 'scopes';
  if items is null or pg_catalog.jsonb_typeof(items) OPERATOR(pg_catalog.<>) 'array' then
    return array[]::pg_catalog.text[];
  end if;
  return array(select pg_catalog.jsonb_array_elements_text(items));
end;$okm$;

-- class: expand
-- kind: create-function
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create function "public"."okm_ctx_tenant"() returns uuid language plpgsql stable security invoker as $okm$declare
  c pg_catalog.jsonb;
begin
  c := "public".okm_ctx();
  if c is null then
    return null;
  end if;
  return nullif(c OPERATOR(pg_catalog.->>) 'tenant', '')::pg_catalog.uuid;
end;$okm$;

-- class: expand
-- kind: create-function
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create function "public"."okm_ctx_unscoped"() returns boolean language plpgsql stable security invoker as $okm$declare
  c pg_catalog.jsonb;
begin
  c := "public".okm_ctx();
  if c is null then
    return false;
  end if;
  return coalesce((c OPERATOR(pg_catalog.->>) 'unscoped') OPERATOR(pg_catalog.=) 'true', false);
end;$okm$;

-- class: expand
-- kind: enable-rls
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."notes" enable row level security;

-- class: expand
-- kind: enable-rls
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."notes" force row level security;

-- class: expand
-- kind: create-policy
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create policy "notes_tenant" on "public"."notes" as permissive for all using ("tenantId" = ( SELECT "public"."okm_ctx_tenant"() AS okm_ctx_tenant)) with check ("tenantId" = ( SELECT "public"."okm_ctx_tenant"() AS okm_ctx_tenant));

-- class: expand
-- kind: create-policy
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create policy "notes_unscoped_select" on "public"."notes" as permissive for select using (( SELECT "public"."okm_ctx_unscoped"() AS okm_ctx_unscoped));
