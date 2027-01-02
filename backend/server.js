import { readDailyMarketPrices, initStorage, saveSnapshot, readSnapshots, saveState, readState, saveCurrentPrice, readCurrentPrices, readCurrentPricesBulk, saveCataloguePrices, saveLogs, readLogs, getLogBankStats, getLogBankVersion } from './storage.js';
import express from 'express';
import {createHash} from 'node:crypto';
import {readSupplyHistory,writeSupplyBatch,readSupplyLogs} from './storage.js';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';

const app = express();
app.set('trust proxy', 1);
const PORT = Number(process.env.PORT || 10000);
const TORN_API_KEY = process.env.TORN_API_KEY;
const FRONTEND_ORIGIN = process.env.FRONTEND_ORIGIN || 'https://torn-trading-hq-app.onrender.com';

app.disable('x-powered-by');
app.use(helmet());
app.use(cors({ origin: FRONTEND_ORIGIN.split(',').map(s => s.trim()), methods: ['GET', 'POST'], allowedHeaders: ['Content-Type'] }));
app.use(express.json({ limit: '2mb' }));
// Price lookups are cached/coalesced separately from inventory and writes.
// Keep their request budget separate so a price sweep cannot starve inventory.
const apiLimiter = rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: 'draft-7', legacyHeaders: false });
const priceReadLimiter = rateLimit({ windowMs: 60_000, limit: 600, standardHeaders: 'draft-7', legacyHeaders: false });
const supplyHistoryLimiter = rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: 'draft-7', legacyHeaders: false });
app.use('/api', (req, res, next) => {
  // History imports must not exhaust the general inventory and log budget.
  if (req.path === '/supply-history') return supplyHistoryLimiter(req, res, next);
  const priceRead = req.method === 'GET' && /^\/(market|bazaar|prices)\/\d+\/?$/.test(req.path);
  const bulkRead = req.method === 'POST' && req.path === '/prices/bulk';
  return (priceRead || bulkRead ? priceReadLimiter : apiLimiter)(req, res, next);
});

const cache = new Map();
let catalogueInFlight = null;
let catalogueRetryAfter = 0;
const CACHE_MS = 30_000;

app.post('/api/startup-diagnostics', async (req, res, next) => {
  try {
    const origin = req.get('origin');
    if (!origin || !FRONTEND_ORIGIN.split(',').map(s => s.trim()).includes(origin))
      return res.status(403).json({error:'Origin not allowed.'});
    const body = req.body || {};
    if (typeof body.session !== 'string' || !Array.isArray(body.events) || body.events.length > 120)
      return res.status(400).json({error:'Invalid startup diagnostic report.'});
    const saved = await readState('startup-diagnostics-v1') || {reports:[]};
    const report = {
      session:body.session.slice(0,80), reason:String(body.reason || '').slice(0,30),
      startedAt:String(body.startedAt || '').slice(0,40), durationMs:Math.max(0,Math.min(600000,Number(body.durationMs)||0)),
      navigation:body.navigation && typeof body.navigation === 'object' ? body.navigation : null,
      events:body.events.slice(-120).map(e=>({at:Math.max(0,Math.min(600000,Number(e?.at)||0)),type:String(e?.type||'').slice(0,40),detail:String(e?.detail||'').slice(0,180)})),
      resources:Array.isArray(body.resources)?body.resources.slice(-80).map(r=>({path:String(r?.path||'').slice(0,180),duration:Math.max(0,Math.min(600000,Number(r?.duration)||0)),size:Math.max(0,Number(r?.size)||0)})):[],
      receivedAt:new Date().toISOString()
    };
    saved.reports = [report,...(Array.isArray(saved.reports)?saved.reports:[])].slice(0,50);
    await saveState('startup-diagnostics-v1',saved);
    res.json({saved:true});
  } catch(error) { next(error); }
});
app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'Torn Trading HQ API', tornKeyConfigured: Boolean(TORN_API_KEY), time: new Date().toISOString() });
});
app.get('/api/cash', async (_req, res, next) => {
  try {
    const data = await tornGet('user/money');
    const money = data.money ?? data;
    const wallet = money.wallet ?? money.money_onhand ?? money.cash_onhand ?? money.onhand;
    if (typeof wallet !== 'number' || !Number.isFinite(wallet)) return res.status(502).json({error:'Torn did not return a usable wallet balance.'});
    res.set('Cache-Control', 'no-store');
    res.json({cash:wallet, fetchedAt:new Date().toISOString()});
  } catch (error) { next(error); }
});

let connectionResult = null;
let connectionPending = null;
app.get('/api/connection-test', async (_req, res, next) => {
  try {
    if (connectionResult && Date.now() - connectionResult.at < 5 * 60_000)
      return res.json(connectionResult.data);
    if (!connectionPending) {
      connectionPending = (async () => {
        try {
          const data = await tornGet('user/basic');
          const profile = data.profile || {};
          const result = {connected:true, player:{id:profile.id ?? null, name:profile.name ?? null}};
          connectionResult = {at:Date.now(), data:result};
          return result;
        } finally { connectionPending = null; }
      })();
    }
    res.json(await connectionPending);
  } catch (error) { next(error); }
});

// Serialize every request made with the Torn key. Central Log Bank imports
// jump ahead of market lookups, while a bounded normal queue prevents inventory
// scans from building an hours-long backlog against Torn's API.
let tornQueueActive = false;
const tornPriorityQueue = [];
const tornNormalQueue = [];
let tornNextRequestAt = 0;
let tornCooldownUntil = 0;
let tornRateLimitStreak = 0;
const TORN_REQUEST_GAP_MS = 1_100;
const TORN_MAX_COOLDOWN_MS = 5 * 60_000;
const TORN_MAX_PENDING_NORMAL = 12;
const waitMs = ms => new Promise(resolve => setTimeout(resolve, ms));

function pumpTornQueue() {
  if (tornQueueActive) return;
  const job = tornPriorityQueue.shift() || tornNormalQueue.shift();
  if (!job) return;
  tornQueueActive = true;
  (async () => {
    try {
      const waitUntil = Math.max(tornNextRequestAt, tornCooldownUntil);
      if (waitUntil > Date.now()) await waitMs(waitUntil - Date.now());
      tornNextRequestAt = Date.now() + TORN_REQUEST_GAP_MS;
      job.resolve(await job.task());
    } catch (error) {
      job.reject(error);
    } finally {
      tornQueueActive = false;
      pumpTornQueue();
    }
  })();
}

function runTornRequest(task, priority = false) {
  return new Promise((resolve, reject) => {
    if (!priority && tornNormalQueue.length >= TORN_MAX_PENDING_NORMAL) {
      const error = new Error('Market refresh deferred because the Torn request queue is busy.');
      error.status = 429;
      reject(error);
      return;
    }
    const job = {task, resolve, reject};
    (priority ? tornPriorityQueue : tornNormalQueue).push(job);
    pumpTornQueue();
  });
}

function noteTornRateLimit(response, body) {
  tornRateLimitStreak = Math.min(tornRateLimitStreak + 1, 6);
  const header = response.headers.get('retry-after');
  const headerMs = header
    ? (Number.isFinite(Number(header)) ? Number(header) * 1000 : Math.max(0, Date.parse(header) - Date.now()))
    : 0;
  const backoffMs = Math.min(TORN_MAX_COOLDOWN_MS, 60_000 * (2 ** (tornRateLimitStreak - 1)));
  tornCooldownUntil = Math.max(tornCooldownUntil, Date.now() + Math.max(headerMs, backoffMs));
  console.warn('[torn-api] Rate limited; pausing all Torn requests for ' +
    Math.ceil((tornCooldownUntil - Date.now()) / 1000) + ' seconds.');
}

async function tornGet(path) {
  if (!TORN_API_KEY) {
    const error = new Error('Torn API key has not been configured on the backend.');
    error.status = 503;
    throw error;
  }
  return runTornRequest(async () => {
    const url = new URL(`https://api.torn.com/v2/${path}`);
    url.searchParams.set('key', TORN_API_KEY);
    const response = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
    const body = await response.text();
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      const rateLimited = response.status === 429 || /too many requests/i.test(body);
      if (rateLimited) noteTornRateLimit(response, body);
      const error = new Error(rateLimited
        ? 'Torn API rate limit reached; requests are paused before retrying.'
        : `Torn API returned a non-JSON response (HTTP ${response.status}).`);
      error.status = rateLimited ? 429 : 502;
      throw error;
    }
    const rateLimited = response.status === 429 || /too many requests|rate limit/i.test(data.error?.error || '');
    if (rateLimited) noteTornRateLimit(response, body);
    else if (response.ok && !data.error) tornRateLimitStreak = 0;
    if (!response.ok || data.error) {
      const error = new Error(rateLimited
        ? 'Torn API rate limit reached; requests are paused before retrying.'
        : (data.error?.error || `Torn API returned HTTP ${response.status}`));
      error.status = rateLimited ? 429 : 502;
      throw error;
    }
    return data;
  }, path.startsWith('user/log') || path.startsWith('user/inventory'));
}

// Shared price coordinator: all callers, including the sampler, use the same
// per-item/source in-flight request and persisted freshness window.
const priceRefreshes = new Map();
const priceMemo = new Map();
const priceRetryAfter = new Map();
function rememberPrice(key, row) {
  if (priceMemo.size >= 5000 && !priceMemo.has(key)) priceMemo.delete(priceMemo.keys().next().value);
  priceMemo.set(key, row);
  return row;
}
function deferPrice(key, source) {
  if (priceRetryAfter.size >= 5000 && !priceRetryAfter.has(key)) priceRetryAfter.delete(priceRetryAfter.keys().next().value);
  priceRetryAfter.set(key, Date.now() + (source === 'bazaar' ? 150_000 : 30_000));
}
function lowestListingPrice(listings) {
  const prices = (Array.isArray(listings) ? listings : []).map(x => Number(x?.price)).filter(x => Number.isFinite(x) && x > 0);
  return prices.length ? Math.min(...prices) : null;
}
async function sharedPrice(itemId, source) {
  const key = source + ':' + itemId;
  if (priceRefreshes.has(key)) return priceRefreshes.get(key);
  const memo = priceMemo.get(key);
  if (memo && ((memo.expires_at && new Date(memo.expires_at).getTime() > Date.now()) || (priceRetryAfter.get(key) || 0) > Date.now())) return memo;
  const job = (async () => {
    const previous = (await readCurrentPrices(itemId)).find(row => row.source === source);
    if (previous) rememberPrice(key, previous);
    if (previous && ((previous.expires_at && new Date(previous.expires_at).getTime() > Date.now()) || (priceRetryAfter.get(key) || 0) > Date.now())) return previous;
    if (!previous && (priceRetryAfter.get(key) || 0) > Date.now()) throw new Error('Price lookup temporarily deferred.');
    try {
      let payload;
      if (source === 'market') {
        payload = await tornGet('market/' + itemId + '/itemmarket');
        const market = payload.itemmarket ?? payload.market?.itemmarket ?? payload;
        const price = lowestListingPrice(market.listings);
        if (!(price > 0)) {
          deferPrice(key, source);
          if (previous) return previous;
          throw new Error('No active Market listings.');
        }
        payload = {...payload, fetchedAt:new Date().toISOString()};
        priceRetryAfter.delete(key);
        return rememberPrice(key, await saveCurrentPrice(itemId, source, price, payload, 30_000));
      }
      const response = await fetch('https://weav3r.dev/api/marketplace/' + itemId + '?limit=10', {
        headers:{accept:'application/json'}, signal:AbortSignal.timeout(15_000)
      });
      const data = await response.json();
      if (!response.ok || !Array.isArray(data?.listings)) throw new Error('Bazaar provider unavailable.');
      const price = lowestListingPrice(data.listings);
      if (!(price > 0)) {
        deferPrice(key, source);
        if (previous) return previous;
        throw new Error('No active Bazaar listings.');
      }
      payload = {...data, fetchedAt:new Date().toISOString()};
      priceRetryAfter.delete(key);
      return rememberPrice(key, await saveCurrentPrice(itemId, source, price, payload, 150_000));
    } catch (error) {
      // A database quota failure must reach the sampler so it can back off.
      // Do not disguise it as a successful refresh of an old observation.
      if (isDatabaseQuotaError(error)) throw error;
      deferPrice(key, source);
      if (!previous) throw error;
      console.warn('[shared-price] Refresh failed for ' + key + ': ' + String(error?.message || error).slice(0, 120));
      return previous; // retain the last good observation, marked stale by the reader
    }
  })().finally(() => priceRefreshes.delete(key));
  priceRefreshes.set(key, job);
  return job;
}
for (const source of ['market','bazaar']) {
  app.get('/api/' + source + '/:itemId', async (req,res,next) => {
    try {
      const id = Number(req.params.itemId);
      if (!/^\d{1,8}$/.test(req.params.itemId) || id < 1) return res.status(400).json({error:'Item ID must be numeric.'});
      if (!await initStorage()) return res.status(503).json({error:'Central pricing database is unavailable.'});
      const row = await sharedPrice(id, source);
      if (!row) return res.status(503).json({error:'Price unavailable.'});
      res.set('Cache-Control','no-store');
      res.json({...row.payload, cached:true, central:true, stale:Boolean(row.expires_at && new Date(row.expires_at).getTime() <= Date.now())});
    } catch(error) { next(error); }
  });
}
app.get('/api/prices/:itemId', async (req, res, next) => {
  try {
    const itemId = Number(req.params.itemId);
    if (!Number.isSafeInteger(itemId) || itemId < 1 || itemId > 99999999) return res.status(400).json({error:'Item ID must be numeric.'});
    if (!await initStorage()) return res.status(503).json({error:'Central pricing database is unavailable.'});
    await Promise.allSettled([sharedPrice(itemId,'market'), sharedPrice(itemId,'bazaar')]);
    const rows=await readCurrentPrices(itemId);
    const prices={};
    for (const row of rows) prices[row.source]={
      price:row.price===null?null:Number(row.price),
      observedAt:row.observed_at,
      expiresAt:row.expires_at,
      stale:Boolean(row.expires_at && new Date(row.expires_at).getTime()<=Date.now()),
      data:row.payload
    };
    res.set('Cache-Control','no-store');
    res.json({itemId,prices,fetchedAt:new Date().toISOString()});
  } catch (error) { next(error); }
});
app.post('/api/prices/bulk', async (req,res,next) => {
  try {
    const ids=req.body?.ids;
    if(!Array.isArray(ids)||ids.length>250) return res.status(400).json({error:'Expected up to 250 item IDs.'});
    const safe=[...new Set(ids.map(Number).filter(id=>Number.isSafeInteger(id)&&id>0&&id<=99999999))];
    if(!await initStorage()) return res.status(503).json({error:'Central pricing database is unavailable.'});
    const rows=await readCurrentPricesBulk(safe);
    const prices={};
    for(const row of rows){
      const id=String(row.item_id);
      if(!prices[id]) prices[id]={};
      prices[id][row.source]={
        price:row.price===null?null:Number(row.price),
        observedAt:row.observed_at,
        expiresAt:row.expires_at,
        stale:Boolean(row.expires_at&&new Date(row.expires_at).getTime()<=Date.now()),
        data:row.payload
      };
    }
    res.set('Cache-Control','no-store');
    res.json({prices,returned:Object.keys(prices).length});
  } catch(error){next(error);}
});

app.post('/api/prices/catalogue', async (req,res,next) => {
  try {
    const origin=req.get('origin');
    if(!origin || !FRONTEND_ORIGIN.split(',').map(s=>s.trim()).includes(origin)) return res.status(403).json({error:'Origin not allowed.'});
    const items=req.body?.items;
    if(!Array.isArray(items) || items.length>500) return res.status(400).json({error:'Expected up to 500 catalogue price records.'});
    const records=[];
    for(const item of items){
      const id=Number(item?.itemId);
      if(!Number.isSafeInteger(id)||id<1||id>99999999) continue;
      for(const [source,value,ttlMs] of [['city',item.cityPrice,24*60*60_000],['base',item.basePrice,7*24*60*60_000]]){
        const price=Number(value);
        if(Number.isFinite(price)&&price>0) records.push({itemId:id,source,price,ttlMs});
      }
    }
    const saved=await saveCataloguePrices(records);
    res.json({saved:true,received:items.length,updated:saved});
  } catch(error){next(error);}
});
// Persist completed sale observations separately from the accounting ledger.
app.get('/api/sales-history', async (_req, res, next) => {
  try {
    const saved = await readState('actual-sales-history-v1');
    const sales = Array.isArray(saved?.sales) ? saved.sales : [];
    const grouped = new Map();
    for (const sale of sales) {
      if (sale.channel === 'City Store') continue;
      const key = String(sale.itemId);
      const row = grouped.get(key) || { itemId:Number(sale.itemId), salesCount:0, unitsSold:0, gross:0, net:0, lastSaleAt:null };
      row.salesCount++;
      row.unitsSold += sale.quantity;
      row.gross += sale.quantity * sale.unitPrice;
      row.net += sale.netProceeds;
      if (!row.lastSaleAt || sale.date > row.lastSaleAt) row.lastSaleAt = sale.date;
      grouped.set(key,row);
    }
    res.set('Cache-Control','no-store');
    res.json({ items:[...grouped.values()].map(row => ({
      ...row, averageSalePrice:row.unitsSold ? row.gross / row.unitsSold : 0,
      averageNetSalePrice:row.unitsSold ? row.net / row.unitsSold : 0
    })) });
  } catch (error) { next(error); }
});
app.post('/api/sales-history', async (req, res, next) => {
  try {
    const origin = req.get('origin');
    if (!origin || !FRONTEND_ORIGIN.split(',').map(s => s.trim()).includes(origin))
      return res.status(403).json({error:'Origin not allowed.'});
    const incoming = req.body?.sales;
    if (!Array.isArray(incoming) || incoming.length > 1000)
      return res.status(400).json({error:'Expected up to 1,000 completed sales.'});
    const saved = await readState('actual-sales-history-v1');
    const byId = new Map((Array.isArray(saved?.sales) ? saved.sales : []).map(sale => [sale.saleId,sale]));
    for (const sale of incoming) {
      const saleId = String(sale?.saleId || '');
      const itemId = Number(sale?.itemId), quantity = Number(sale?.quantity);
      const unitPrice = Number(sale?.unitPrice), date = new Date(sale?.date);
      if (!saleId || saleId.length > 160 || !Number.isSafeInteger(itemId) || itemId < 1 ||
          !Number.isSafeInteger(quantity) || quantity < 1 || !Number.isFinite(unitPrice) || unitPrice <= 0 ||
          !Number.isFinite(date.getTime()))
        return res.status(400).json({error:'A sale record contains invalid item, quantity, price, date or ID.'});
      const gross = quantity * unitPrice;
      const marketFee = ['Abroad','City Store'].includes(sale.channel) ? 0 : gross * 0.05;
      const anonymousFee = !['Abroad','City Store'].includes(sale.channel) && sale.anonymous === true && gross > 1000000 ? gross * 0.10 : 0;
      byId.set(saleId, {
        saleId, itemId, quantity, unitPrice, date:date.toISOString(),
        channel:['Abroad','City Store'].includes(sale.channel) ? sale.channel : 'Market/Bazaar',
        anonymous:sale.anonymous === true,
        netProceeds:gross-marketFee-anonymousFee
      });
    }
    const sales = [...byId.values()].sort((a,b) => a.date.localeCompare(b.date)).slice(-20000);
    await saveState('actual-sales-history-v1',{sales});
    res.json({saved:true, totalSales:sales.length, received:incoming.length});
  } catch (error) { next(error); }
});

app.get('/api/inventory', async (req, res, next) => {
  try {
    const allowedCategories = new Set([
      'All', 'Alcohol', 'Artifact', 'Booster', 'Candy', 'Car', 'Clothing',
      'Collectible', 'Defensive', 'Drug', 'Energy Drink', 'Enhancer', 'Flower',
      'Jewelry', 'Material', 'Medical', 'Melee', 'Other', 'Plushie', 'Primary',
      'Secondary', 'Special', 'Supply Pack', 'Temporary', 'Tool'
    ]);
    const category = String(req.query.cat || 'All').trim();
    if (!allowedCategories.has(category)) {
      return res.status(400).json({ error: 'Unsupported inventory category.' });
    }
    const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
    const limit = req.query.limit === undefined ? 250 : Number(req.query.limit);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 250) {
      return res.status(400).json({ error: 'Inventory pagination values are invalid.' });
    }
    const cacheKey = `inventory:${category}:${offset}:${limit}`;
    const cached = cache.get(cacheKey);
    if (cached && Date.now() - cached.at < 60_000) {
      return res.json({ ...cached.data, cached: true });
    }
    const query = new URLSearchParams({ cat: category, offset: String(offset), limit: String(limit) });
    const data = await tornGet(`user/inventory?${query.toString()}`);
    const result = { ...data, cached: false, fetchedAt: new Date().toISOString() };
    cache.set(cacheKey, { at: Date.now(), data: result });
    res.json(result);
  } catch (error) { next(error); }
});

const inventorySnapshotCategories = new Set([
  'Alcohol', 'Artifact', 'Booster', 'Candy', 'Car', 'Clothing', 'Collectible',
  'Defensive', 'Drug', 'Energy Drink', 'Enhancer', 'Flower', 'Jewelry',
  'Material', 'Medical', 'Melee', 'Other', 'Plushie', 'Primary', 'Secondary',
  'Special', 'Supply Pack', 'Temporary', 'Tool'
]);

app.get('/api/inventory-snapshot', async (_req, res, next) => {
  try {
    const entries = await Promise.all([...inventorySnapshotCategories].map(async category => {
      const saved = await readState('inventory_snapshot:' + category);
      return saved ? [category, saved] : null;
    }));
    res.set('Cache-Control', 'no-store');
    res.json({ categories: Object.fromEntries(entries.filter(Boolean)), savedAt: new Date().toISOString() });
  } catch (error) { next(error); }
});

app.post('/api/inventory-snapshot', async (req, res, next) => {
  try {
    const category = String(req.body?.category || '');
    const items = req.body?.items;
    if (!inventorySnapshotCategories.has(category) || !Array.isArray(items) || items.length > 2500) {
      return res.status(400).json({ error: 'Invalid inventory snapshot.' });
    }
    const safeItems = items.filter(item => item && typeof item === 'object' &&
      item.equipped !== true && item.is_equipped !== true);
    const fetchedAt = typeof req.body?.fetchedAt === 'string' ? req.body.fetchedAt : new Date().toISOString();
    await saveState('inventory_snapshot:' + category, { items: safeItems, fetchedAt });
    res.json({ saved: true, category, itemCount: safeItems.length, fetchedAt });
  } catch (error) { next(error); }
});

app.get('/api/log-bank/status', async (_req, res, next) => {
  try {
    if (!await initStorage()) return res.status(503).json({error:'Central activity log database is unavailable.'});
    const [version, sync] = await Promise.all([
      getLogBankVersion(),
      readState('central-log-bank-v1')
    ]);
    res.set('Cache-Control','no-store');
    res.json({version, sync:sync || null, source:'postgresql'});
  } catch(error) { next(error); }
});

app.get('/api/supply-log-bank', async (req,res,next) => {
  try {
    const from=req.query.from===undefined?null:Number(req.query.from);
    const to=req.query.to===undefined?null:Number(req.query.to);
    const limit=req.query.limit===undefined?1000:Number(req.query.limit);
    if(from!==null&&(!Number.isSafeInteger(from)||from<0))return res.status(400).json({error:'Invalid supply bank start timestamp.'});
    if(to!==null&&(!Number.isSafeInteger(to)||to<0))return res.status(400).json({error:'Invalid supply bank end timestamp.'});
    if(!Number.isSafeInteger(limit)||limit<1||limit>5000)return res.status(400).json({error:'Supply bank limit must be between 1 and 5000.'});
    const types=req.query.log===undefined?[]:String(req.query.log).split(',').map(Number);
    if(types.length>20||types.some(x=>!Number.isSafeInteger(x)||x<1))return res.status(400).json({error:'Invalid supply bank log type selection.'});
    const [logs,sync,supplyBackfill]=await Promise.all([
      readSupplyLogs({from,to,types,limit}),
      readState('central-log-bank-v1'),
      readState('supply-wallet-backfill-v1')
    ]);
    res.set('Cache-Control','no-store');
    res.json({logs,sync:sync||null,supplyBackfill,source:'supply-postgresql'});
  } catch(error){next(error);}
});

app.get('/api/log-bank', async (req, res, next) => {
  try {
    const from = req.query.from === undefined ? null : Number(req.query.from);
    const to = req.query.to === undefined ? null : Number(req.query.to);
    const limit = req.query.limit === undefined ? 1000 : Number(req.query.limit);
    if (from !== null && (!Number.isSafeInteger(from) || from < 0)) return res.status(400).json({error:'Invalid bank start timestamp.'});
    if (to !== null && (!Number.isSafeInteger(to) || to < 0)) return res.status(400).json({error:'Invalid bank end timestamp.'});
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5000) return res.status(400).json({error:'Bank limit must be between 1 and 5000.'});
    const types = req.query.log === undefined ? [] : String(req.query.log).split(',').map(Number);
    if (types.length > 20 || types.some(x => !Number.isSafeInteger(x) || x < 1)) return res.status(400).json({error:'Invalid bank log type selection.'});
    const includeStats = req.query.stats !== '0';
    const [logs, sync, stats] = await Promise.all([
      readLogs({from,to,types,limit}),
      readState('central-log-bank-v1'),
      includeStats ? getLogBankStats() : Promise.resolve(null)
    ]);
    res.set('Cache-Control','no-store');
    const supplyBackfill = await readState('supply-wallet-backfill-v1');
    res.json({logs,stats,sync:sync || null,supplyBackfill,source:'postgresql'});
  } catch(error) { next(error); }
});

app.get('/api/logs', async (req, res, next) => {
  try {
    const limit = req.query.limit === undefined ? 5000 : Number(req.query.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5000) {
      return res.status(400).json({ error: 'Log limit must be between 1 and 5000.' });
    }
    const from = req.query.from === undefined ? null : Number(req.query.from);
    const to = req.query.to === undefined ? null : Number(req.query.to);
    if (from !== null && (!Number.isSafeInteger(from) || from < 0)) return res.status(400).json({error:'Invalid log start timestamp.'});
    if (to !== null && (!Number.isSafeInteger(to) || to < 0)) return res.status(400).json({error:'Invalid log end timestamp.'});
    const types = req.query.log === undefined ? [] : String(req.query.log).split(',').map(Number);
    if (types.length > 20 || types.some(x => !Number.isSafeInteger(x) || x < 1)) return res.status(400).json({error:'Invalid log type selection.'});
    if (!await initStorage()) return res.status(503).json({error:'Central activity log database is unavailable.'});
    const sync = await readState('central-log-bank-v1');
    // Return stored logs without initiating or extending any historical import.
    // Previously saved logs remain readable; ingestion is forward-only.
    const logs = await readLogs({from,to,types,limit});
    res.set('Cache-Control','no-store');
    res.json({log:logs,source:'postgresql',sync,fetchedAt:new Date().toISOString()});
  } catch (error) { next(error); }
});

app.get('/api/trades', async (req, res, next) => {
  try {
    const limit = req.query.limit === undefined ? 100 : Number(req.query.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) return res.status(400).json({error:'Trade limit must be between 1 and 100.'});
    const thirtyDaysAgo = Math.floor(Date.now() / 1000) - 30 * 24 * 60 * 60;
    const query = new URLSearchParams({cat:'finished', limit:String(limit), sort:'desc', from:String(thirtyDaysAgo)});
    if (req.query.from !== undefined) {
      const from = Number(req.query.from);
      if (!Number.isSafeInteger(from) || from < 0) return res.status(400).json({error:'Invalid trade start timestamp.'});
      query.set('from',String(from));
    }
    if (req.query.to !== undefined) {
      const to = Number(req.query.to);
      if (!Number.isSafeInteger(to) || to < 0) return res.status(400).json({error:'Invalid trade end timestamp.'});
      query.set('to',String(to));
    }
    const data = await tornGet('user/trades?' + query.toString());
    res.set('Cache-Control','no-store');
    res.json({...data,fetchedAt:new Date().toISOString()});
  } catch (error) { next(error); }
});

app.get('/api/trades/:tradeId', async (req, res, next) => {
  try {
    const tradeId = String(req.params.tradeId);
    if (!/^\d{1,12}$/.test(tradeId)) return res.status(400).json({error:'Trade ID must be numeric.'});
    const data = await tornGet('user/' + encodeURIComponent(tradeId) + '/trade');
    res.set('Cache-Control','no-store');
    res.json({...data,fetchedAt:new Date().toISOString()});
  } catch (error) { next(error); }
});

app.get('/api/items', async (_req, res, next) => {
  try {
    const key = 'items:list';
    const cached = cache.get(key);
    if (cached && Date.now() - cached.at < 60 * 60_000)
      return res.json({ ...cached.data, cached: true });
    if (Date.now() < catalogueRetryAfter && cached)
      return res.json({ ...cached.data, cached: true, stale: true });
    if (Date.now() < catalogueRetryAfter) {
      res.set('Retry-After', String(Math.ceil((catalogueRetryAfter - Date.now()) / 1000)));
      return res.status(429).json({error:'Catalogue temporarily rate limited; retry later.'});
    }
    if (!catalogueInFlight) {
      catalogueInFlight = (async () => {
        try {
          const data = await tornGet('torn/items');
          const result = { ...data, cached: false, fetchedAt: new Date().toISOString() };
          cache.set(key, { at: Date.now(), data: result });
          return result;
        } catch (error) {
          if (error.status === 429) catalogueRetryAfter = Date.now() + 60_000;
          throw error;
        } finally { catalogueInFlight = null; }
      })();
    }
    try { return res.json(await catalogueInFlight); }
    catch (error) {
      if (cached && error.status === 429) return res.json({ ...cached.data, cached: true, stale: true });
      throw error;
    }
  } catch (error) { next(error); }
});

// Daily UTC snapshot of YATA's public foreign-shop stock and shop prices.
// This endpoint is read-only and stores its snapshot in a dedicated hq_state key;
// it does not touch Supply Packs, inventory quantities, or financial ledgers.
app.get('/api/overseas-prices', async (_req, res, next) => {
  try {
    if (!await initStorage()) return res.status(503).json({error:'Database unavailable for overseas price snapshots.'});
    const stateKey = 'overseas-travel-stock-v1';
    const utcDay = new Date().toISOString().slice(0, 10);
    const saved = await readState(stateKey);
    if (saved?.utcDay === utcDay && saved?.payload?.stocks && typeof saved.payload.stocks === 'object') {
      res.set('Cache-Control', 'no-store');
      return res.json({...saved, cached: true, stale: false});
    }
    try {
      const response = await fetch('https://yata.yt/api/v1/travel/export/', {
        headers: {accept:'application/json'},
        signal: AbortSignal.timeout(15_000)
      });
      if (!response.ok) throw new Error('YATA foreign-shop feed returned HTTP ' + response.status + '.');
      const payload = await response.json();
      const countries = payload?.stocks;
      const countryKeys = ['mex','cay','can','haw','uni','arg','swi','jap','chi','uae','sou'];
      if (!countries || typeof countries !== 'object' ||
          !countryKeys.some(key => Array.isArray(countries[key]?.stocks))) {
        throw new Error('YATA foreign-shop feed did not contain a valid country stock list.');
      }
      const snapshot = {
        utcDay,
        fetchedAt: new Date().toISOString(),
        sourceTimestamp: Number(payload.timestamp) || null,
        payload: {stocks: Object.fromEntries(countryKeys.map(key => {
          const country = countries[key] || {};
          return [key, {
            update: Number(country.update) || 0,
            stocks: (Array.isArray(country.stocks) ? country.stocks : []).filter(item =>
              Number.isSafeInteger(Number(item?.id)) && Number(item.id) > 0 &&
              Number.isFinite(Number(item?.cost)) && Number(item.cost) > 0
            ).map(item => ({
              id: Number(item.id),
              name: String(item.name || '').slice(0, 120),
              quantity: Math.max(0, Number(item.quantity) || 0),
              cost: Number(item.cost)
            }))
          }];
        }))}
      };
      await saveState(stateKey, snapshot);
      res.set('Cache-Control', 'no-store');
      return res.json({...snapshot, cached: false, stale: false});
    } catch (fetchError) {
      if (saved?.payload?.stocks && typeof saved.payload.stocks === 'object') {
        res.set('Cache-Control', 'no-store');
        return res.json({...saved, cached: true, stale: true, refreshError:'Overseas prices could not refresh today; showing the last saved snapshot.'});
      }
      throw fetchError;
    }
  } catch (error) { next(error); }
});

// Public market observations only; no personal trading data is exposed here.
app.get('/api/price-history/:itemId', async (req, res, next) => {
  try {
    const id = Number(req.params.itemId);
    const minutes = Number(req.query.minutes || 60);
    if (!Number.isSafeInteger(id) || id < 1 || ![60,360,1440,10080].includes(minutes))
      return res.status(400).json({error:'Invalid item or time range.'});
    if (!await initStorage()) return res.status(503).json({error:'Database not configured.'});
    res.json({observations: await readSnapshots(id, minutes)});
  } catch (error) { next(error); }
});

// UTC daily extrema of actual stored player-market observations only.
app.get('/api/price-daily/:itemId', async (req,res,next) => {
  try {
    const id=Number(req.params.itemId);
    if (!Number.isSafeInteger(id)||id<1) return res.status(400).json({error:'Invalid item.'});
    if (!await initStorage()) return res.status(503).json({error:'Database not configured.'});
    res.set('Cache-Control','no-store');
    res.json({days:await readDailyMarketPrices(id)});
  } catch(error) { next(error); }
});

// Scanner selections are shared by this single-user dashboard. Only the configured
// frontend may update the bounded, non-sensitive list of item IDs.
// A reporting cutoff only: never delete or alter the inventory ledger.
app.get('/api/performance-period', async (_req, res, next) => {
  try {
    if (!await initStorage()) return res.status(503).json({error:'Database unavailable'});
    const since = await readState('performance-period');
    if (!await readState('test-period-dec29-2026-initialized')) {
      await saveState('performance-period', '2026-12-29T00:00:00.000Z');
      await saveState('test-period-dec29-2026-initialized', true);
      return res.json({since:'2026-12-29T00:00:00.000Z'});
    }
    res.json({since});
  } catch (error) { next(error); }
});
app.post('/api/performance-period', async (_req, res, next) => {
  try {
    if (!await initStorage()) return res.status(503).json({error:'Database unavailable'});
    const since = new Date().toISOString();
    await saveState('performance-period', since);
    res.json({since});
  } catch (error) { next(error); }
});

app.post('/api/scanner-watchlist', async (req, res, next) => {
  try {
    const origin = req.get('origin');
    if (!origin || !FRONTEND_ORIGIN.split(',').map(s => s.trim()).includes(origin))
      return res.status(403).json({error:'Origin not allowed.'});
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || ids.length > 8 || ids.some(id => !Number.isSafeInteger(id) || id < 1))
      return res.status(400).json({error:'Expected up to eight item IDs.'});
    if (!await initStorage()) return res.status(503).json({error:'Database not configured.'});
    const selected = [...new Set(ids)];
    await saveState('scanner-watchlist', selected);
    trackedIds = selected;
    res.json({ids:trackedIds});
    void samplePrices();
  } catch (error) { next(error); }
});

// Refresh prices for recorded supply rewards independently of the scanner watchlist.
// Only one reward per cycle, to avoid flooding the Torn API or database.
let rewardSampling = false;
let rewardPriceCursor = 0;
let rewardPriceRetryAt = 0;
async function sampleSupplyRewardPrices() {
  if (rewardSampling || !TORN_API_KEY || !process.env.DATABASE_URL || Date.now() < rewardPriceRetryAt) return;
  rewardSampling = true;
  try {
    const batches = await readSupplyHistory();
    const ids = [...new Set(batches.flatMap(b => Array.isArray(b.payload?.items) ? b.payload.items : [])
      .map(x => Number(x.itemId)).filter(id => Number.isSafeInteger(id) && id > 0))].sort((a,b)=>a-b);
    if (!ids.length) return;
    const id = ids[rewardPriceCursor % ids.length];
    rewardPriceCursor = (rewardPriceCursor + 1) % ids.length;
    const results = await Promise.allSettled([sharedPrice(id,'market'),sharedPrice(id,'bazaar')]);
    const failure = results.find(x=>x.status==='rejected');
    if (failure) {
      if (isDatabaseQuotaError(failure.reason)) rewardPriceRetryAt = Date.now()+300000;
      console.warn('[supply-price] item='+id+' '+String(failure.reason?.message||failure.reason).slice(0,120));
    }
  } catch (error) {
    if (isDatabaseQuotaError(error)) rewardPriceRetryAt = Date.now()+300000;
    console.warn('[supply-price] '+String(error?.message||error).slice(0,120));
  } finally { rewardSampling = false; }
}
if (process.env.DATABASE_URL) {
  setTimeout(()=>{void sampleSupplyRewardPrices();}, 20000).unref();
  setInterval(()=>{void sampleSupplyRewardPrices();}, 30000).unref();
}

// Server-side sampling continues while the service is running, even with the browser closed.
let trackedIds = [...new Set((process.env.TRACKED_ITEM_IDS || '').split(',')
  .map(x => Number(x.trim())).filter(x => Number.isSafeInteger(x) && x > 0))].slice(0, 8);
let sampling = false;
let priceSamplerRetryAt = 0;
let priceSamplerLastRun = null;
let priceSamplerLastError = null;
app.get('/api/price-sampler-status', async (_req,res,next) => {
  try {
    const rows = await readCurrentPricesBulk(trackedIds);
    res.set('Cache-Control','no-store');
    res.json({sampling, trackedIds, lastRun:priceSamplerLastRun, retryAt:priceSamplerRetryAt || null,
      lastError:priceSamplerLastError, prices:rows.filter(r=>['market','bazaar'].includes(r.source)).map(r=>({
        itemId:r.item_id, source:r.source, observedAt:r.observed_at, expiresAt:r.expires_at,
        stale:!r.expires_at || new Date(r.expires_at).getTime() <= Date.now()
      }))});
  } catch(error) { next(error); }
});
async function samplePrices() {
  if (sampling || !trackedIds.length || !process.env.DATABASE_URL || Date.now() < priceSamplerRetryAt) return;
  sampling = true;
  priceSamplerLastError = null;
  try {
    await initStorage();
    for (const id of trackedIds) {
      try {
        const results = await Promise.allSettled([sharedPrice(id,'market'), sharedPrice(id,'bazaar')]);
        const failed = results.find(result => result.status === 'rejected');
        if (failed) {
          priceSamplerLastError = String(failed.reason?.message || failed.reason).slice(0, 160);
          if (isDatabaseQuotaError(failed.reason)) {
            priceSamplerRetryAt = Date.now() + 5 * 60_000;
            break;
          }
        }
      } catch (error) {
        priceSamplerLastError = String(error?.message || error).slice(0, 160);
        if (isDatabaseQuotaError(error)) {
          priceSamplerRetryAt = Date.now() + 5 * 60_000;
          break;
        }
        console.warn('[price-sampler] Database unavailable; will retry.');
      }
    }
    priceSamplerLastRun = new Date().toISOString();
  } catch (error) {
    priceSamplerLastError = String(error?.message || error).slice(0, 160);
    if (isDatabaseQuotaError(error)) priceSamplerRetryAt = Date.now() + 5 * 60_000;
  } finally { sampling = false; console.info("[price-sampler] run="+priceSamplerLastRun+" items="+trackedIds.length+" retryAt="+(priceSamplerRetryAt||0)+" error="+(priceSamplerLastError||"none")); }
}
if (process.env.DATABASE_URL) {
  // Restore the scanner selection after restarts; environment IDs are a fallback.
  void (async () => {
    try {
      const saved = await readState('scanner-watchlist');
      if (Array.isArray(saved)) trackedIds = saved.filter(id => Number.isSafeInteger(id) && id > 0).slice(0, 8);
      await samplePrices();
    } catch { console.warn('[price-sampler] Could not restore scanner selection.'); }
  })();
  setInterval(samplePrices, 30_000).unref();
}


const crimeOriginAllowed = req => {
  const origin=req.get('origin');
  return Boolean(origin && FRONTEND_ORIGIN.split(',').map(s=>s.trim()).includes(origin));
};
app.get('/api/crimes', async (_req,res,next) => {
  try {
    if(!await initStorage()) return res.status(503).json({error:'Database unavailable'});
    const [individual,organized]=await Promise.all([
      readState('crime-tracker-individual-v1'),readState('crime-tracker-organized-v1')
    ]);
    res.set('Cache-Control','no-store');
    res.json({individual:Array.isArray(individual)?individual:[],organized:Array.isArray(organized)?organized:[]});
  } catch(error){next(error);}
});
app.post('/api/crimes', async (req,res,next) => {
  try {
    if(!crimeOriginAllowed(req)) return res.status(403).json({error:'Origin not allowed.'});
    const individual=req.body?.individual, organized=req.body?.organized;
    if(!Array.isArray(individual)||!Array.isArray(organized)||individual.length>10000||organized.length>5000)
      return res.status(400).json({error:'Invalid crime history payload.'});
    const validDate=v=>Number.isFinite(Date.parse(v));
    const cleanIndividual=individual.map(x=>{
      const id=String(x?.id||''); const type=String(x?.crimeType||'').trim();
      const date=String(x?.date||''); const outcome=x?.outcome;
      const cash=Number(x?.cashReward||0), expenses=Number(x?.expenses||0);
      if(!id||id.length>100||!type||type.length>100||!validDate(date)||!['success','failure','critical'].includes(outcome)||
         !Number.isFinite(cash)||cash<0||!Number.isFinite(expenses)||expenses<0) throw new Error('An individual crime record has invalid fields.');
      const rewards=Array.isArray(x.rewards)?x.rewards.slice(0,100).map(r=>{
        const name=String(r?.name||'').trim(),quantity=Number(r?.quantity||1),value=r?.marketValue===null||r?.marketValue===undefined?null:Number(r.marketValue);
        if(!name||name.length>120||!Number.isSafeInteger(quantity)||quantity<1||(value!==null&&(!Number.isFinite(value)||value<0))) throw new Error('An item reward has invalid fields.');
        const unitMarketPrice=r?.unitMarketPrice===null||r?.unitMarketPrice===undefined?null:Number(r.unitMarketPrice);
        if(unitMarketPrice!==null&&(!Number.isFinite(unitMarketPrice)||unitMarketPrice<0)) throw new Error('An item reward has an invalid unit market price.');
        return {name,quantity,marketValue:value,...(Number.isSafeInteger(Number(r?.itemId))&&Number(r.itemId)>0?{itemId:Number(r.itemId)}:{}),unitMarketPrice};
      }):[];
      const sourceLogIds=Array.isArray(x.sourceLogIds)?x.sourceLogIds.slice(0,100).map(v=>String(v).slice(0,64)):[];
      const outcomeId=x.outcomeId===null||x.outcomeId===undefined?null:String(x.outcomeId).slice(0,40);
      return {id,crimeType:type,date:new Date(date).toISOString(),outcome,criticalReason:['Jail','Injury','Injury / hospital','Hospital'].includes(x.criticalReason)?x.criticalReason:null,injuryHospital:x.injuryHospital===true,hospitalized:x.hospitalized===true,jailed:x.jailed===true,cashReward:cash,expenses,rewards,sourceLogIds,outcomeId,notes:String(x.notes||'').slice(0,1000),createdAt:String(x.createdAt||new Date().toISOString())};
    });
    const cleanOrganized=organized.map(x=>{
      const id=String(x?.id||''),type=String(x?.crimeType||'').trim(),date=String(x?.date||'');
      if(!id||id.length>100||!type||type.length>100||!validDate(date)||!['success','failure','pending'].includes(x.outcome))
        throw new Error('An Organized Crime record has invalid fields.');
      const allocations=Array.isArray(x.allocations)?x.allocations.slice(0,100).map(a=>{
        const member=String(a?.member||'').trim(),amount=Number(a?.amount||0);
        if(!member||member.length>100||!Number.isFinite(amount)||amount<0) throw new Error('An OC payout allocation has invalid fields.');
        return {member,amount,status:a.status==='paid'?'paid':'pending'};
      }):[];
      return {id,crimeType:type,date:new Date(date).toISOString(),outcome:x.outcome,members:Array.isArray(x.members)?x.members.slice(0,100).map(v=>String(v).slice(0,100)):[],factionCash:Number.isFinite(Number(x.factionCash))?Math.max(0,Number(x.factionCash)):0,factionItemRewards:String(x.factionItemRewards||'').slice(0,1000),losses:Number.isFinite(Number(x.losses))?Math.max(0,Number(x.losses)):0,allocations,notes:String(x.notes||'').slice(0,1000),createdAt:String(x.createdAt||new Date().toISOString())};
    });
    if(!await initStorage()) return res.status(503).json({error:'Database unavailable'});
    await Promise.all([saveState('crime-tracker-individual-v1',cleanIndividual),saveState('crime-tracker-organized-v1',cleanOrganized)]);
    res.json({saved:true,individual:cleanIndividual.length,organized:cleanOrganized.length});
  } catch(error){ if(error instanceof Error && error.message.includes('invalid')) return res.status(400).json({error:error.message}); next(error); }
});

// Browser history is imported without deleting its local copy. Revisions are
// retained even on conflict, so a stale browser cannot overwrite newer data.
app.get('/api/supply-history', async (_req,res,next)=>{
  try { res.set('Cache-Control','no-store'); res.json({batches:await readSupplyHistory()}); }
  catch(e){next(e);}
});
app.post('/api/supply-history', async (req,res,next)=>{
  try{
    const origin=req.get('origin');
    if(!origin || !FRONTEND_ORIGIN.split(',').map(s=>s.trim()).includes(origin))
      return res.status(403).json({error:'Origin not allowed.'});
    const {batch,expected=null}=req.body||{};
    if(!batch || typeof batch.id!=='string' || !batch.id || batch.id.length>160 ||
       (batch.items!==undefined && !Array.isArray(batch.items)) || (batch.packTypes!==undefined && !Array.isArray(batch.packTypes)) ||
       (expected!==null && (typeof expected!=='string'|| !/^[a-f0-9]{64}$/.test(expected))))
      return res.status(400).json({error:'Invalid supply batch: '+(!batch?'missing batch':typeof batch.id!=='string'||!batch.id?'missing ID':batch.id.length>160?'ID exceeds 160 characters':!Array.isArray(batch.items)?'items is not an array':!Array.isArray(batch.packTypes)?'packTypes is not an array':'invalid expected revision')});
    const revision=createHash('sha256').update(JSON.stringify(batch)).digest('hex');
    const result=await writeSupplyBatch(batch.id,revision,batch,expected);
    res.status(result.conflict?409:200).json(result);
  }catch(e){next(e);}
});

app.use((error, req, res, _next) => {
  const status = Number(error.status) || 500;
  // Log the upstream message (never the request URL or API key) so Torn failures can be diagnosed.
  console.error(`[api-error] ${status} ${req.method} ${req.path}: ${String(error.message || 'Unknown error').slice(0, 240)}`);

  res.status(status).json({
    error: status >= 500 ? 'The market data service could not complete the request.' : error.message,
    details: String(error.message || 'Unknown error').slice(0, 240)
  });
});


// Import every individual Torn activity record. Torn's UI may visually group
// similar events, but the API returns each event with its own unique ID.
let centralLogSyncBusy = false;
let databaseQuotaBackoffUntil = 0;
const isDatabaseQuotaError = error => /quota|exceeded.*limit|limit.*exceeded/i.test(String(error?.message || error));
function nextLogQuery(link) {
  if (!link || typeof link !== 'string') return null;
  try {
    const url = new URL(link, 'https://api.torn.com');
    if (url.hostname !== 'api.torn.com' || url.pathname !== '/v2/user/log') return null;
    url.searchParams.delete('key');
    return url.searchParams.toString() || null;
  } catch { return null; }
}
function logEntriesFrom(payload) {
  const candidates = [payload?.log, payload?.logs, payload?.data?.log, payload?.user?.log];
  for (const value of candidates) {
    if (Array.isArray(value)) return value;
    if (value && typeof value === 'object') return Object.entries(value).map(([id, entry]) =>
      entry && typeof entry === 'object' ? {...entry, id:entry.id ?? id} : entry);
  }
  return [];
}
// Forward-only Central Log Bank ingestion. The activation timestamp is written
// once and never moved backwards. Previously stored rows are left untouched.
async function syncCentralLogBank() {
  if (centralLogSyncBusy || !TORN_API_KEY || Date.now() < databaseQuotaBackoffUntil) return;
  centralLogSyncBusy = true;
  try {
    if (!await initStorage()) return;
    const state = await readState('central-log-bank-v1') || {};
    const payload = await tornGet('user/log?limit=100');
    if (!payload || !('log' in payload || 'logs' in payload)) throw Error('Unrecognized Torn log response');
    const entries = logEntriesFrom(payload);
    const inserted = await saveLogs(entries);
    const newest = Math.max(0,...entries.map(e=>Number(e.timestamp)||0));
    const types = [...new Set(entries.map(x=>Number(x?.log?.id ?? x?.log ?? x?.details?.id ?? x?.type?.id ?? x?.type)).filter(Number.isFinite))];
    state.liveFetched = entries.length;
    state.liveInserted = inserted;
    state.liveTypes = types;
    state.lastPageFetched = entries.length;
    state.lastPageInserted = inserted;
    state.lastPageTypes = types;
    state.lastSuccess = new Date().toISOString();
    state.lastError = null;
    state.latestObserved = newest;
    state.ingestionMode = 'latest-unfiltered';
    state.priority = {forwardOnly:false, latestObserved:newest};
    await saveState('central-log-bank-v1',state);
    console.info('[central-log-bank] latest fetched='+entries.length+' inserted='+inserted+' newest='+newest+' types='+types.join(','));
  } catch(error) {
    if (isDatabaseQuotaError(error)) databaseQuotaBackoffUntil = Date.now()+5*60_000;
    else {
      try {
        const state = await readState('central-log-bank-v1') || {};
        state.lastError = String(error.message || error).slice(0,240);
        state.lastAttempt = new Date().toISOString();
        await saveState('central-log-bank-v1',state);
      } catch {}
    }
    console.warn('[central-log-bank] Sync failed: '+String(error.message || error).slice(0,180));
  } finally { centralLogSyncBusy = false; }
}
// Recover recent supply activity even when the unfiltered log feed is empty.
// Reuse the central bank and its unique log IDs; never modify saved batches.
let supplyRecoveryBusy = false;
async function recoverRecentSupplyLogs() {
  if (supplyRecoveryBusy || !TORN_API_KEY || Date.now() < databaseQuotaBackoffUntil) return;
  supplyRecoveryBusy = true;
  try {
    if (!await initStorage()) return;
    const now = Math.floor(Date.now()/1000);
    const groups = ['2330,2350,2360,2370,2390,2400,2405,2406,2407,2480','2500,2510,2520,2525,2605,2615,4001,9020,1112,1225','4201'];
    for (let group = 0; group < groups.length; group++) {
    const stateKey = 'supply-recovery-v3-' + group;
    const state = await readState(stateKey) || {};
    const from = Math.max(0, Number(state.cursor) || now-7200);
    const to = Number(state.to) || now;
    const query = state.query ? new URLSearchParams(state.query) : new URLSearchParams({
      log:groups[group],
      limit:'100',from:String(Math.max(0,from-1)),to:String(to)
    });
    const payload = await tornGet('user/log?' + query.toString());
    if (!Array.isArray(payload?.log) && !(payload?.log && typeof payload.log === 'object'))
      throw Error('Unrecognized supply log response');
    const entries = logEntriesFrom(payload);
    const inserted = await saveLogs(entries);
    let next = entries.length >= 100 ? nextLogQuery(payload?._metadata?.links?.prev || payload?._metadata?.links?.next) : null;
    if (!next && entries.length >= 100) {
      const oldest = Math.min(...entries.map(e=>Number(e.timestamp)).filter(Number.isFinite));
      if (!Number.isFinite(oldest) || oldest <= from-1) throw Error('Supply recovery pagination requires a cursor');
      next = new URLSearchParams(query);
      next.set('from',String(Math.max(0,from-1)));
      next.set('to',String(oldest-1));
      next = next.toString();
    }
    await saveState(stateKey, {cursor:next?from:to,to:next?to:null,query:next||null,lastSuccess:new Date().toISOString(),fetched:entries.length,inserted});
    console.info('[supply-recovery] group='+group+' fetched='+entries.length+' inserted='+inserted+' more='+Boolean(next)+' from='+new Date(from*1000).toISOString()+' to='+new Date(to*1000).toISOString());
    }
  } catch(error) {
    console.warn('[supply-recovery] '+String(error.message||error).slice(0,180));
  } finally { supplyRecoveryBusy = false; }
}
// Read-only diagnostic: compare latest activity with the bounded recovery window.
setTimeout(async () => {
  try {
    const p = await tornGet('user/log?limit=100');
    const rows = logEntriesFrom(p);
    console.info('[log-diagnostic] latest='+rows.length+' newest='+Math.max(0,...rows.map(x=>Number(x.timestamp)||0))+
      ' server='+Math.floor(Date.now()/1000)+' keys='+Object.keys(p||{}).join(','));
    const q = await tornGet('user/log?limit=100&log=2330,2350,2360,2370,2390,2400,2405,2406,2407,2480,2500,2510,2520,2525,2605,2615,4001');
    const matches = logEntriesFrom(q);
    console.info('[log-diagnostic] sample-types='+JSON.stringify(rows.slice(0,12).map(x=>({type:x.log?.id??x.log??x.details?.id, time:x.timestamp, dataKeys:Object.keys(x.data||{})}))));
    console.info('[log-diagnostic] latest-openings='+matches.length+' newest='+Math.max(0,...matches.map(x=>Number(x.timestamp)||0)));
  } catch(e) { console.warn('[log-diagnostic] '+String(e.message||e).slice(0,150)); }
}, 15000).unref();
// Replay the full supported supply window, independently of the forward-only
// central cursor. Existing log IDs are deduplicated; never delete history.
let supplyBackfillBusy = false;
async function backfillSupplyHistory() {
  if (supplyBackfillBusy || !TORN_API_KEY || Date.now() < databaseQuotaBackoffUntil) return;
  supplyBackfillBusy = true;
  try {
    if (!await initStorage()) return;
    const key = 'supply-wallet-backfill-v1';
    const start = Math.floor(Date.parse('2026-12-29T00:00:00Z')/1000);
    const now = Math.floor(Date.now()/1000)-60;
    const state = await readState(key) || {};
    if (state.done && Number(state.through) >= now-60) return;
    const from = Number(state.from) || start;
    const to = Number(state.to) || now;
    const query = state.query ? new URLSearchParams(state.query) : new URLSearchParams({
      log:'2405,1112,1225,4201',limit:'100',from:String(from),to:String(to)
    });
    const payload = await tornGet('user/log?' + query.toString());
    if (!Array.isArray(payload?.log) && !(payload?.log && typeof payload.log === 'object'))
      throw Error('Unrecognized supply backfill response');
    const entries = logEntriesFrom(payload);
    const inserted = await saveLogs(entries);
    let next = nextLogQuery(payload?._metadata?.links?.prev || payload?._metadata?.links?.next);
    if (!next && entries.length >= 100) {
      const oldest = Math.min(...entries.map(e=>Number(e.timestamp)).filter(Number.isFinite));
      if (!Number.isFinite(oldest) || oldest <= from) throw Error('Supply backfill needs a pagination cursor');
      const q = new URLSearchParams(query); q.set('to',String(oldest-1)); next=q.toString();
    }
    // Torn can return the same already-stored page for a nanostamp cursor.
    // Advance the bounded historical scan instead of replaying it forever.
    if (next && inserted === 0 && entries.length >= 100) {
      const currentNano = query.get('nanostamp');
      const nextNano = new URLSearchParams(next).get('nanostamp');
      const oldest = Math.min(...entries.map(e=>Number(e.timestamp)).filter(Number.isFinite));
      if (currentNano && nextNano && Number(currentNano.slice(0,10)) === Number(nextNano.slice(0,10)) && Number.isFinite(oldest) && oldest > from) {
        const q = new URLSearchParams(query);
        q.delete('nanostamp'); q.set('to',String(oldest-1)); next=q.toString();
        console.info('[supply-backfill] repeated cursor; advancing to '+new Date((oldest-1)*1000).toISOString());
      }
    }
    if (next && next === query.toString()) throw Error('Supply backfill cursor did not advance');
    await saveState(key,next ? {from,to,query:next,done:false} : {from:to+1,through:to,done:true});
    console.info('[supply-backfill] fetched='+entries.length+' inserted='+inserted+' more='+Boolean(next));
  } catch (e) { console.warn('[supply-backfill] '+String(e.message||e).slice(0,160)); }
  finally { supplyBackfillBusy=false; }
}
setTimeout(()=>{void backfillSupplyHistory();},12000).unref();
setInterval(()=>{void backfillSupplyHistory();},60000).unref();

setTimeout(() => { void recoverRecentSupplyLogs(); }, 5000).unref();
setInterval(() => { void recoverRecentSupplyLogs(); }, 60_000).unref();

setTimeout(() => { void syncCentralLogBank(); }, 3000).unref();
setInterval(() => { void syncCentralLogBank(); }, 30_000).unref();


// Net worth audit: independent of the trading ledger. Preserve observations
// across restarts, with UTC day boundaries and Torn's source timestamp.
let networthBusy=false;
async function sampleNetworth(){
 if(networthBusy||!TORN_API_KEY||!process.env.DATABASE_URL||Date.now()<databaseQuotaBackoffUntil)return;
 networthBusy=true;
 try{
  if(!await initStorage())return;
  const data=await tornGet('user/networth');
  const n=data.networth??data;
  const raw=n.total??n.networth??n.networth_total??n.total_networth;
  const total=Number(raw);
  if(raw==null||!Number.isFinite(total)||total<0)throw Error('Unrecognized net worth response');
  const now=new Date().toISOString(), day=now.slice(0,10);
  const history=await readState('networth-audit-v1')||[];
  const rows=Array.isArray(history)?history:[];
  let row=rows.find(x=>x.day===day);
  if(!row){row={day,first:total,last:total,firstObservedAt:now,lastObservedAt:now,sourceTimestamp:n.timestamp??null};rows.push(row);}
  else {row.last=total;row.lastObservedAt=now;row.sourceTimestamp=n.timestamp??null;}
  await saveState('networth-audit-v1',rows);
 }catch(e){if(isDatabaseQuotaError(e))databaseQuotaBackoffUntil=Date.now()+5*60_000;console.warn('[networth] '+String(e.message||e).slice(0,160));}
 finally{networthBusy=false;}
}
app.get('/api/networth-history',async(req,res,next)=>{
 try{
  if(!await initStorage())return res.status(503).json({error:'Database unavailable'});
  const rows=await readState('networth-audit-v1')||[];
  res.set('Cache-Control','no-store');res.json({days:Array.isArray(rows)?rows:[]});
 }catch(e){next(e);}
});
setTimeout(()=>{void sampleNetworth();},5000).unref();
setInterval(()=>{void sampleNetworth();},15*60_000).unref();

// Wallet snapshots: only a boundary observation can be called the UTC opening balance.
// Persist in the database, independently of browser sessions.
let walletSnapshotBusy=false;
async function captureUtcWallet(day) {
 if(walletSnapshotBusy || !TORN_API_KEY || !process.env.DATABASE_URL) return;
 walletSnapshotBusy=true;
 try {
  if(!await initStorage()) return;
  const key='wallet-opening-v1-'+day;
  if(await readState(key)) return;
  const data=await tornGet('user/money');
  const m=data.money??data;
  const cash=m.wallet??m.money_onhand??m.cash_onhand??m.onhand;
  const at=new Date();
  if(typeof cash!=='number'||!Number.isFinite(cash)||cash<0) throw Error('Invalid wallet');
  // Do not substitute a later balance if the boundary was missed.
  if(at.toISOString().slice(0,10)!==day || at.getUTCHours()!==0 || at.getUTCMinutes()!==0) return;
  await saveState(key,{day,cash,capturedAt:at.toISOString()});
 } catch(e){console.warn('[wallet-opening] '+String(e.message||e).slice(0,160));}
 finally{walletSnapshotBusy=false;}
}
function scheduleUtcWallet(){
 const now=Date.now(), next=(Math.floor(now/86400000)+1)*86400000;
 setTimeout(()=>{
  const day=new Date(next).toISOString().slice(0,10);
  void captureUtcWallet(day);
  // Retry transient failures within the opening minute, without overwriting a snapshot.
  for (const delay of [10000,30000,50000]) setTimeout(()=>{void captureUtcWallet(day);},delay).unref();
  scheduleUtcWallet();
 },Math.max(0,next-now)).unref();
}
scheduleUtcWallet();
// A restart during the opening minute may still recover a near-boundary observation.
if(new Date().getUTCHours()===0 && new Date().getUTCMinutes()===0) void captureUtcWallet(new Date().toISOString().slice(0,10));
app.get('/api/wallet-opening/:day',async(req,res,next)=>{
 try{
  if(!/^\d{4}-\d{2}-\d{2}$/.test(req.params.day)) return res.status(400).json({error:'Invalid UTC day'});
  if(!await initStorage()) return res.status(503).json({error:'Database unavailable'});
  const snapshot=await readState('wallet-opening-v1-'+req.params.day);
  res.set('Cache-Control','no-store').json({snapshot:snapshot??null});
 }catch(e){next(e);}
});

// Bind the HTTP server independently of background log synchronization.
app.listen(PORT, "0.0.0.0", () => {
  console.log(`Torn Trading HQ API listening on port ${PORT}`);
});
