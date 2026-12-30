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
  if (!Number.isSafeInteger(Number(itemId)) || Number(itemId) <= 0 || !['market','bazaar','city'].includes(source) || !Number.isFinite(price) || price <= 0) return;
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

export async function saveCurrentPrice(itemId, source, price, payload = {}, ttlMs = null, observedAt = new Date()) {
  const id = Number(itemId);
  if (!Number.isSafeInteger(id) || id <= 0 || !['market','bazaar','city','base'].includes(source)) return;
  const numericPrice = Number(price);
  const validPrice = Number.isFinite(numericPrice) && numericPrice > 0 ? numericPrice : null;
  if (!await initStorage()) return;
  const expiresAt = Number.isFinite(ttlMs) && ttlMs > 0 ? new Date(Date.now() + ttlMs) : null;
  const result = await pool.query(`
    INSERT INTO hq_item_prices(item_id,source,price,observed_at,expires_at,payload)
    VALUES($1,$2,$3,$4,$5,$6::jsonb)
    ON CONFLICT(item_id,source) DO UPDATE SET
      price=EXCLUDED.price, observed_at=EXCLUDED.observed_at,
      expires_at=EXCLUDED.expires_at, payload=EXCLUDED.payload
    RETURNING item_id,source,price,observed_at,expires_at,payload
  `, [id, source, validPrice, observedAt, expiresAt, JSON.stringify(payload && typeof payload === 'object' ? payload : {})]);
  if (validPrice && ['market','bazaar','city'].includes(source)) {
    await saveSnapshot(id, source, validPrice, observedAt);
  }
  return result.rows[0] ?? null;
}
export async function readCurrentPrices(itemId) {
  const id = Number(itemId);
  if (!Number.isSafeInteger(id) || id <= 0 || !await initStorage()) return [];
  const result = await pool.query('SELECT item_id,source,price,observed_at,expires_at,payload FROM hq_item_prices WHERE item_id=$1 ORDER BY source', [id]);
  return result.rows;
}
export async function readCurrentPrice(itemId, source) {
  const rows = await readCurrentPrices(itemId);
  return rows.find(row => row.source === source) ?? null;
}

export async function saveCataloguePrices(records) {
  if (!Array.isArray(records) || !records.length || !await initStorage()) return 0;
  const safe = records.filter(row =>
    Number.isSafeInteger(Number(row.itemId)) && Number(row.itemId) > 0 &&
    ['city','base'].includes(row.source) &&
    Number.isFinite(Number(row.price)) && Number(row.price) > 0
  ).map(row => ({
    item_id:Number(row.itemId), source:row.source, price:Number(row.price),
    ttl_ms:row.source === 'city' ? 24*60*60_000 : 7*24*60*60_000
  }));
  if (!safe.length) return 0;
  const result = await pool.query(`
    WITH changed AS (
      INSERT INTO hq_item_prices(item_id,source,price,observed_at,expires_at,payload)
      SELECT x.item_id,x.source,x.price,now(),
        now() + (x.ttl_ms * interval '1 millisecond'),
        '{"catalogue":true}'::jsonb
      FROM jsonb_to_recordset($1::jsonb) AS x(
        item_id integer, source text, price numeric, ttl_ms integer
      )
      ON CONFLICT(item_id,source) DO UPDATE SET
        price=EXCLUDED.price, observed_at=now(),
        expires_at=EXCLUDED.expires_at, payload=EXCLUDED.payload
      WHERE hq_item_prices.price IS DISTINCT FROM EXCLUDED.price
      RETURNING item_id,source,price,observed_at
    )
    , snapshots AS (
      INSERT INTO hq_price_snapshots(item_id,source,observed_at,price)
      SELECT item_id,source,observed_at,price FROM changed
      WHERE source='city' AND price IS NOT NULL
      ON CONFLICT DO NOTHING
      RETURNING 1
    )
    SELECT count(*)::int AS updated FROM changed
  `, [JSON.stringify(safe)]);
  return Number(result.rows[0]?.updated || 0);
}

export async function readCurrentPricesBulk(itemIds) {
  const ids = [...new Set((Array.isArray(itemIds) ? itemIds : [])
    .map(Number).filter(id => Number.isSafeInteger(id) && id > 0 && id <= 99999999))].slice(0,250);
  if (!ids.length || !await initStorage()) return [];
  const result = await pool.query(
    'SELECT item_id,source,price,observed_at,expires_at,payload FROM hq_item_prices WHERE item_id = ANY($1::int[]) ORDER BY item_id,source',
    [ids]
  );
  return result.rows;
}
