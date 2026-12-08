-- class: expand
-- name: fk

-- class: expand
-- kind: add-column
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."tasks" add column "ownerId" integer;

-- class: expand
-- kind: add-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE; SHARE ROW EXCLUSIVE on "public"."owners"
alter table "public"."tasks" add constraint "tasks_ownerId_fkey" foreign key ("ownerId") references "public"."owners" ("id") not valid;

-- class: expand
-- kind: validate-constraint
-- action: ddl
-- lock: SHARE UPDATE EXCLUSIVE; ROW SHARE on "public"."owners"
-- okm-allow OKM1532: fixture
alter table "public"."tasks" validate constraint "tasks_ownerId_fkey";
