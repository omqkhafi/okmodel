-- class: expand
-- name: volatile

-- class: expand
-- kind: add-column
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."tasks" add column "prio" integer;

-- class: expand
-- kind: set-default
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."tasks" alter column "prio" set default ((random() * (10)::double precision))::integer;

-- class: expand
-- kind: backfill-expand
-- action: backfill
-- lock: ROW EXCLUSIVE
-- backfill table="public"."tasks" key="id" batch=1000
-- transactional: false
update "public"."tasks" set "prio" = ((random() * (10)::double precision))::integer where "prio" is null and ($1::text is null or "id" > $1::integer) and ($2::text is null or "id" <= $2::integer);

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."tasks" add constraint "tasks_prio_notnull" check ("prio" is not null) not valid;

-- class: expand
-- kind: validate-constraint
-- action: ddl
-- lock: SHARE UPDATE EXCLUSIVE
alter table "public"."tasks" validate constraint "tasks_prio_notnull";

-- class: expand
-- kind: add-column
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."tasks" alter column "prio" set not null;

-- class: expand
-- kind: drop-not-null-check
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."tasks" drop constraint "tasks_prio_notnull";
