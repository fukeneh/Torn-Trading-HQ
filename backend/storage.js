import pg from 'pg';

const url = process.env.DATABASE_URL;
const pool = url ? new pg.Pool({ connectionString: url, max: 3, connectionTimeoutMillis: 10000, idleTimeoutMillis: 30000 }) : null;
let ready;
export function initStorage() {
  if (!pool) return Promise.resolve(false);
  if (!ready) ready = pool.query(`
    CREATE TABLE IF NOT EXISTS hq_price_snapshots (
      item_id integer NOT NULL,
      source text NOT NULL,
      observed_at timestamptz NOT NULL,
      price numeric NOT NULL CHECK (price > 0),
      PRIMARY KEY (item_id, source, observed_at)
    );
    CREATE INDEX IF NOT EXISTS hq_price_snapshots_time ON hq_price_snapshots(observed_at);
    CREATE TABLE IF NOT EXISTS hq_state (
      state_key text PRIMARY KEY,
      value jsonb NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
  `).then(() => true).catch(error => { ready = undefined; throw error; });
  return ready;
}
export async function saveSnapshot(itemId, source, price, time = new Date()) {
  if (!Number.isSafeInteger(Number(itemId)) || Number(itemId) <= 0 || !['market','bazaar'].includes(source) || !Number.isFinite(price) || price <= 0) return;
  if (!await initStorage()) return;
  await pool.query('INSERT INTO hq_price_snapshots(item_id,source,observed_at,price) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING', [itemId, source, time, price]);
}
export async function readSnapshots(itemId, minutes = 60) {
  if (!await initStorage()) return [];
  const r = await pool.query('SELECT source, observed_at, price FROM hq_price_snapshots WHERE item_id=$1 AND observed_at >= now() - ($2::int * interval \'1 minute\') ORDER BY observed_at', [itemId, minutes]);
  return r.rows;
}
export async function saveState(key, value) {
  if (!await initStorage()) return;
  await pool.query('INSERT INTO hq_state(state_key,value) VALUES($1,$2::jsonb) ON CONFLICT(state_key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()', [key, JSON.stringify(value)]);
}
export async function readState(key) {
  if (!await initStorage()) return null;
  const r = await pool.query('SELECT value FROM hq_state WHERE state_key=$1', [key]);
  return r.rows[0]?.value ?? null;
}
