-- class: contract
-- name: drop_tenant_unique

-- class: contract
-- kind: drop-index
-- action: ddl
-- lock: SHARE UPDATE EXCLUSIVE
-- transactional: false
drop index concurrently "public"."tasks_id_workspace_id_idx";

-- class: contract
-- kind: drop-index
-- action: ddl
-- lock: SHARE UPDATE EXCLUSIVE
-- transactional: false
drop index concurrently "public"."projects_id_workspace_id_idx";

-- class: contract
-- kind: drop-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."members" drop constraint "members_id_workspace_id_key";

-- class: contract
-- kind: drop-constraint
-- action: ddl
-- lock: ACCESS EXCLUSIVE
alter table "public"."comments" drop constraint "comments_id_workspace_id_key";
