-- READ ONLY (a read-only transaction that rolls back). Counts every table, so that a restored copy
-- can be compared with production (docs/production-backup-and-restore-rehearsal.md).
-- Numbers only: no row contents.
begin transaction read only;
select json_build_object(
  'server_version', current_setting('server_version'),
  'latest_migration', (select max(version) from supabase_migrations.schema_migrations),
  'rows', (select json_object_agg(t, n order by t) from (
      select table_schema || '.' || table_name as t,
             (xpath('/row/c/text()', query_to_xml(
                format('select count(*) as c from %I.%I', table_schema, table_name),
                false, true, '')))[1]::text::bigint as n
        from information_schema.tables
       where table_schema in ('public', 'auth', 'supabase_migrations')
         and table_type = 'BASE TABLE') x)
) as clickai_row_counts;
rollback;
