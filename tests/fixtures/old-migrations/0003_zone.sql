-- class: contract
-- name: zone

-- class: contract
-- kind: set-column-type
-- action: ddl
-- lock: ACCESS EXCLUSIVE
-- weight: rewrite
-- okm-allow OKM1524: fixture
alter table "public"."tasks" alter column "seen" set data type timestamptz using "seen"::timestamptz;
