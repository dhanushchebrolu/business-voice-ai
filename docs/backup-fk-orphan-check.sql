-- READ ONLY. For every foreign key: rows whose (non-null) reference has no matching parent row.
-- Needed after a data-only restore loaded with session_replication_role = replica, which skips the
-- foreign-key checks during the load. Prints one line per constraint; nothing is changed.
begin transaction read only;
do $$
declare
  c record;
  child_cols text;
  parent_cols text;
  not_null text;
  join_on text;
  orphans bigint;
  total int := 0;
  bad int := 0;
begin
  for c in
    select con.conname, con.conrelid::regclass as child, con.confrelid::regclass as parent,
           con.conkey, con.confkey, con.convalidated, n.nspname
      from pg_constraint con
      join pg_namespace n on n.oid = con.connamespace
     where con.contype = 'f' and n.nspname in ('public', 'auth', 'storage')
     order by n.nspname, con.conrelid::regclass::text, con.conname
  loop
    select string_agg(format('ch.%I', a.attname), ', ' order by k.ord),
           string_agg(format('ch.%I is not null', a.attname), ' and ' order by k.ord)
      into child_cols, not_null
      from unnest(c.conkey) with ordinality k(attnum, ord)
      join pg_attribute a on a.attrelid = c.child and a.attnum = k.attnum;
    select string_agg(format('pa.%I = ch.%I', pa.attname, ca.attname), ' and ' order by k.ord)
      into join_on
      from unnest(c.conkey, c.confkey) with ordinality k(catt, patt, ord)
      join pg_attribute ca on ca.attrelid = c.child and ca.attnum = k.catt
      join pg_attribute pa on pa.attrelid = c.parent and pa.attnum = k.patt;
    execute format('select count(*) from %s ch where %s and not exists (select 1 from %s pa where %s)',
                   c.child, not_null, c.parent, join_on) into orphans;
    total := total + 1;
    if orphans > 0 or not c.convalidated then bad := bad + 1; end if;
    raise notice '% | %.% -> % | orphans % | validated %',
      case when orphans > 0 or not c.convalidated then 'FAIL' else 'ok  ' end,
      c.child, c.conname, c.parent, orphans, c.convalidated;
  end loop;
  raise notice 'SUMMARY foreign keys checked %, failing %', total, bad;
end $$;
rollback;
