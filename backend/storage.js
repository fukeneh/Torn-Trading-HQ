import pg from 'pg';

const url = process.env.CORE_DATABASE_URL || process.env.DATABASE_URL;
const pool = url ? new pg.Pool({ connectionString: url, max: 3, connectionTimeoutMillis: 10000, idleTimeoutMillis: 30000 }) : null;
const makePool = url => url ? new pg.Pool({connectionString:url,max:2,connectionTimeoutMillis:10000,idleTimeoutMillis:30000}) : null;
const pricingPool = makePool(process.env.PRICING_DATABASE_URL);
const supplyPool = makePool(process.env.SUPPLY_DATABASE_URL);
const crimePool = makePool(process.env.CRIME_DATABASE_URL);
const analyticsPool = makePool(process.env.ANALYTICS_DATABASE_URL);
const priceDb = pricingPool || pool;
function stateDb(key) {
  if (key.startsWith('price_cache:')) return priceDb;
  if (key.startsWith('crime-tracker-')) return crimePool || pool;
  if (key === 'networth-audit-v1') return analyticsPool || pool;
  if (key.startsWith('supply-pack-')) return supplyPool || pool;
  return pool;
}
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
    CREATE TABLE IF NOT EXISTS hq_logs (
      log_id text PRIMARY KEY,
      log_type integer,
      occurred_at timestamptz NOT NULL,
      payload jsonb NOT NULL,
      stored_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS hq_logs_time_type ON hq_logs(occurred_at, log_type);
    CREATE TABLE IF NOT EXISTS hq_state (
      state_key text PRIMARY KEY,
      value jsonb NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
  `).then(() => true).catch(error => { ready = undefined; throw error; });
  return ready;
}
export async function saveLogs(entries) {
  if (!Array.isArray(entries) || !entries.length || !await initStorage()) return 0;
  const safe = entries.filter(x => x && typeof x === 'object' && x.id !== undefined && x.id !== null)
    .map(x => ({
      log_id: String(x.id).slice(0, 160),
      log_type: Number(x.log?.id ?? x.log ?? x.details?.id ?? x.type?.id ?? x.type) || null,
      occurred_at: Number.isFinite(Number(x.timestamp)) ? new Date(Number(x.timestamp) * 1000) : new Date(),
      payload: x
    }));
  if (!safe.length) return 0;
  const result = await pool.query(`
    INSERT INTO hq_logs(log_id,log_type,occurred_at,payload)
    SELECT x.log_id,x.log_type,x.occurred_at,x.payload
    FROM jsonb_to_recordset($1::jsonb) AS x(
      log_id text, log_type integer, occurred_at timestamptz, payload jsonb
    )
    ON CONFLICT(log_id) DO UPDATE SET
      log_type = COALESCE(hq_logs.log_type, EXCLUDED.log_type)
    WHERE hq_logs.log_type IS NULL AND EXCLUDED.log_type IS NOT NULL
    RETURNING log_id
  `, [JSON.stringify(safe)]);
  // Keep an independent durable copy of the activity bank in the supply
  // database. Core remains authoritative; a mirror failure must not lose it.
  if (supplyPool && safe.length) {
    try {
      await supplyPool.query(`
        INSERT INTO hq_logs(log_id,log_type,occurred_at,payload)
        SELECT x.log_id,x.log_type,x.occurred_at,x.payload
        FROM jsonb_to_recordset($1::jsonb) AS x(
          log_id text, log_type integer, occurred_at timestamptz, payload jsonb)
        ON CONFLICT(log_id) DO NOTHING
      `, [JSON.stringify(safe)]);
    } catch (error) {
      console.warn('[log-bank-mirror] Supply copy failed: ' + String(error.message || error).slice(0,120));
    }
  }
  return result.rowCount || 0;
}
export async function readLogs({from = null, to = null, types = [], limit = 1000} = {}) {
  if (!await initStorage()) return [];
  const safeLimit = Math.max(1, Math.min(5000, Number(limit) || 1000));
  const safeTypes = (Array.isArray(types) ? types : []).map(Number).filter(x => Number.isSafeInteger(x) && x > 0);
  const result = await pool.query(`
    SELECT log_id AS id, log_type AS log, floor(extract(epoch from occurred_at))::bigint AS timestamp, payload
    FROM hq_logs
    WHERE ($1::bigint IS NULL OR occurred_at >= to_timestamp($1))
      AND ($2::bigint IS NULL OR occurred_at <= to_timestamp($2))
      AND (cardinality($3::int[]) = 0 OR log_type = ANY($3::int[]))
    ORDER BY occurred_at DESC, log_id DESC
    LIMIT $4
  `, [from, to, safeTypes, safeLimit]);
  return result.rows.map(row => ({...row.payload, id:row.id, log:row.log ?? row.payload?.log ?? row.payload?.details?.id, timestamp:Number(row.timestamp)}));
}
// Supply reporting reads from its own database. Mirror the requested source
// window from the central bank first so older activity is recovered as well as
// future inserts; Torn log_id is the immutable deduplication key.
export async function readSupplyLogs({from = null, to = null, types = [], limit = 1000} = {}) {
  if (!await initStorage()) return [];
  const safeLimit = Math.max(1, Math.min(5000, Number(limit) || 1000));
  const safeTypes = (Array.isArray(types) ? types : []).map(Number).filter(x => Number.isSafeInteger(x) && x > 0);
  const source = await readLogs({from,to,types:safeTypes,limit:safeLimit});
  const db = supplyPool || pool;
  if (db !== pool) {
    await db.query(`
      CREATE TABLE IF NOT EXISTS hq_logs (
        log_id text PRIMARY KEY, log_type integer, occurred_at timestamptz NOT NULL,
        payload jsonb NOT NULL, stored_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS hq_logs_time_type ON hq_logs(occurred_at, log_type);
    `);
  }
  if (source.length) {
    const rows = source.map(x => ({
      log_id:String(x.id),
      log_type:Number(x.log?.id ?? x.log ?? x.details?.id ?? x.type?.id ?? x.type) || null,
      occurred_at:new Date(Number(x.timestamp) * 1000),
      payload:x
    }));
    await db.query(`
      INSERT INTO hq_logs(log_id,log_type,occurred_at,payload)
      SELECT x.log_id,x.log_type,x.occurred_at,x.payload
      FROM jsonb_to_recordset($1::jsonb) AS x(
        log_id text, log_type integer, occurred_at timestamptz, payload jsonb)
      ON CONFLICT(log_id) DO UPDATE SET
        log_type=COALESCE(hq_logs.log_type,EXCLUDED.log_type)
      WHERE hq_logs.log_type IS NULL AND EXCLUDED.log_type IS NOT NULL
    `,[JSON.stringify(rows)]);
  }
  const result = await db.query(`
    SELECT log_id AS id,log_type AS log,
      floor(extract(epoch from occurred_at))::bigint AS timestamp,payload
    FROM hq_logs
    WHERE ($1::bigint IS NULL OR occurred_at >= to_timestamp($1))
      AND ($2::bigint IS NULL OR occurred_at <= to_timestamp($2))
      AND (cardinality($3::int[])=0 OR log_type=ANY($3::int[]))
    ORDER BY occurred_at DESC,log_id DESC LIMIT $4
  `,[from,to,safeTypes,safeLimit]);
  return result.rows.map(row=>({...row.payload,id:row.id,log:row.log ?? row.payload?.log ?? row.payload?.details?.id,timestamp:Number(row.timestamp)}));
}

export async function getLogBankVersion() {
  if (!await initStorage()) return null;
  const result = await pool.query('SELECT max(stored_at) AS version FROM hq_logs');
  return result.rows[0]?.version ? new Date(result.rows[0].version).toISOString() : null;
}
export async function getLogBankStats() {
  if (!await initStorage()) return {total:0,oldest:null,newest:null};
  const result = await pool.query(`
    SELECT count(*)::int AS total,
      floor(extract(epoch from min(occurred_at)))::bigint AS oldest,
      floor(extract(epoch from max(occurred_at)))::bigint AS newest
    FROM hq_logs
  `);
  const row = result.rows[0] || {};
  const byType = await pool.query(`
    SELECT log_type, count(*)::int AS count
    FROM hq_logs
    GROUP BY log_type
    ORDER BY count(*) DESC
  `);
  return {
    total:Number(row.total || 0),
    oldest:row.oldest === null ? null : Number(row.oldest),
    newest:row.newest === null ? null : Number(row.newest),
    byType:byType.rows.map(x=>({type:x.log_type===null?null:Number(x.log_type),count:Number(x.count)}))
  };
}

export async function saveSnapshot(itemId, source, price, time = new Date()) {
  if (!Number.isSafeInteger(Number(itemId)) || Number(itemId) <= 0 || !['market','bazaar','city'].includes(source) || !Number.isFinite(price) || price <= 0) return;
  if (!await initStorage()) return;
  await priceDb.query('INSERT INTO hq_price_snapshots(item_id,source,observed_at,price) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING', [itemId, source, time, price]);
}
export async function readSnapshots(itemId, minutes = 60) {
  if (!await initStorage()) return [];
  const r = await priceDb.query('SELECT source, observed_at, price FROM hq_price_snapshots WHERE item_id=$1 AND observed_at >= now() - ($2::int * interval \'1 minute\') ORDER BY observed_at', [itemId, minutes]);
  return r.rows;
}
export async function saveState(key, value) {
  if (!await initStorage()) return;
  await stateDb(key).query('INSERT INTO hq_state(state_key,value) VALUES($1,$2::jsonb) ON CONFLICT(state_key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()', [key, JSON.stringify(value)]);
}
export async function readState(key) {
  if (!await initStorage()) return null;
  const r = await stateDb(key).query('SELECT value FROM hq_state WHERE state_key=$1', [key]);
  return r.rows[0]?.value ?? null;
}

export async function saveCurrentPrice(itemId, source, price, payload = {}, ttlMs = null, observedAt = new Date()) {
  const id = Number(itemId);
  if (!Number.isSafeInteger(id) || id <= 0 || !['market','bazaar','city','base'].includes(source)) return;
  const numericPrice = Number(price);
  const validPrice = Number.isFinite(numericPrice) && numericPrice > 0 ? numericPrice : null;
  if (!await initStorage()) return;
  const expiresAt = Number.isFinite(ttlMs) && ttlMs > 0 ? new Date(Date.now() + ttlMs) : null;
  const result = await priceDb.query(`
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
  const result = await priceDb.query('SELECT item_id,source,price,observed_at,expires_at,payload FROM hq_item_prices WHERE item_id=$1 ORDER BY source', [id]);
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
  const result = await priceDb.query(`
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
  const result = await priceDb.query(
    'SELECT item_id,source,price,observed_at,expires_at,payload FROM hq_item_prices WHERE item_id = ANY($1::int[]) ORDER BY item_id,source',
    [ids]
  );
  return result.rows;
}

/* Supply history: immutable revisions retain the original browser records and
   all later edits. A head pointer changes only after a matching revision. */
let supplyReady;
async function initSupplyHistory(){
  if(!await initStorage()) throw Error('Database unavailable');
  const db=supplyPool || pool;
  if(!supplyReady) supplyReady=db.query(`
    CREATE TABLE IF NOT EXISTS hq_supply_revisions(
      batch_id text NOT NULL, revision text NOT NULL, payload jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(batch_id,revision));
    CREATE TABLE IF NOT EXISTS hq_supply_heads(
      batch_id text PRIMARY KEY, revision text NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY(batch_id,revision) REFERENCES hq_supply_revisions(batch_id,revision));
  `).catch(e=>{supplyReady=undefined;throw e;});
  await supplyReady; return db;
}
export async function readSupplyHistory(){
  const db=await initSupplyHistory();
  const r=await db.query('SELECT h.batch_id,h.revision,r.payload FROM hq_supply_heads h JOIN hq_supply_revisions r USING(batch_id,revision) ORDER BY h.batch_id');
  return r.rows;
}
export async function writeSupplyBatch(id,revision,payload,expected){
  const db=await initSupplyHistory(), c=await db.connect();
  try{
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[id]);
    const current=(await c.query('SELECT revision FROM hq_supply_heads WHERE batch_id=$1',[id])).rows[0]?.revision||null;
    await c.query('INSERT INTO hq_supply_revisions(batch_id,revision,payload) VALUES($1,$2,$3::jsonb) ON CONFLICT DO NOTHING',[id,revision,JSON.stringify(payload)]);
    if(current!==revision && current!==expected){
      await c.query('COMMIT'); return {conflict:true,revision:current};
    }
    await c.query('INSERT INTO hq_supply_heads(batch_id,revision) VALUES($1,$2) ON CONFLICT(batch_id) DO UPDATE SET revision=EXCLUDED.revision,updated_at=now()',[id,revision]);
    await c.query('COMMIT'); return {conflict:false,revision};
  }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}

 // Daily extrema are derived from stored observations; no extra Torn API calls.
 export async function readDailyMarketPrices(itemId) {
   const id=Number(itemId);
   if (!Number.isSafeInteger(id)||id<1||!await initStorage()) return [];
   const r=await priceDb.query(`
     SELECT (observed_at AT TIME ZONE 'UTC')::date::text AS day,
       min(price) AS low, max(price) AS high, count(*)::int AS observations,
       min(observed_at) AS first_observed, max(observed_at) AS last_observed
     FROM hq_price_snapshots WHERE item_id=$1 AND source='market'
     GROUP BY (observed_at AT TIME ZONE 'UTC')::date ORDER BY day DESC
   `,[id]);
   return r.rows;
 }
