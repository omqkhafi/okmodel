-- class: expand
-- name: init

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."owners" (
  "id" integer not null,
  constraint "owners_pkey" primary key ("id")
);

-- class: expand
-- kind: create-table
-- action: ddl
-- lock: ACCESS EXCLUSIVE
create table "public"."tasks" (
  "id" integer not null,
  "seen" timestamp,
  "title" text,
  constraint "tasks_pkey" primary key ("id")
);
