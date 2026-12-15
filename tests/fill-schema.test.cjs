// Run with @electric-sql/pglite available to Node. Nothing connects to Supabase.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { PGlite } = require('@electric-sql/pglite');

const read = name => readFileSync(join(__dirname, '..', name), 'utf8');
const schema = read('supabase-schema.sql');
const old = schema.replace(", fill_type text constraint fill_ups_fill_type_check check (fill_type in ('full', 'partial'))", '');
const change = read('supabase/migrations/20261215090957_classify_fuel_fills.sql');
const seed = `insert into public.vehicles (id, rego) values ('test', 'TEST');
insert into public.fill_ups (id, vehicle_id, fill_date, distance_km, litres, price_per_litre)
values ('legacy', 'test', '2026-11-01', 400, 35, 2.10);`;
const rows = async (db, sql) => (await db.query(sql)).rows;

for (const fresh of [false, true]) {
  test(fresh ? 'new install schema' : 'additive migration on existing schema', async () => {
    const db = new PGlite();
    try {
      await db.exec('create role anon; create role authenticated;');
      await db.exec(fresh ? schema : old);
      await db.exec(seed);
      const baseline = await rows(db, "select id, vehicle_id, fill_date, distance_km, litres, price_per_litre, created_at from fill_ups order by id");
      if (!fresh) {
        await db.exec(change);
        await db.exec(change);
      }
      assert.deepEqual(await rows(db, 'select id, vehicle_id, fill_date, distance_km, litres, price_per_litre, created_at from fill_ups order by id'), baseline);
      await db.exec(`set role anon;
        insert into fill_ups (id, vehicle_id, fill_date, distance_km, litres, price_per_litre, fill_type)
        values ('topup', 'test', '2026-11-02', 826, 7.44, 2.690, 'partial');
        insert into fill_ups (id, vehicle_id, fill_date, distance_km, litres, price_per_litre)
        values ('old-app', 'test', '2026-11-03', 10, 20, 2.000);`);
      assert.deepEqual(await rows(db, 'select id, fill_type from fill_ups order by id'), [
        { id: 'legacy', fill_type: null }, { id: 'old-app', fill_type: null }, { id: 'topup', fill_type: 'partial' }
      ]);
      await db.exec("update fill_ups set fill_type='full' where id='topup'");
      await assert.rejects(db.exec("update fill_ups set fill_type='unknown' where id='topup'"), /fill_ups_fill_type_check/);
      assert.deepEqual(await rows(db, "select fill_type from fill_ups where id='topup'"), [{ fill_type: 'full' }]);
    } finally {
      await db.close();
    }
  });
}
