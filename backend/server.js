import { initStorage, saveSnapshot, readSnapshots, saveState, readState, saveCurrentPrice, readCurrentPrices, readCurrentPricesBulk, saveCataloguePrices, saveLogs, readLogs, getLogBankStats } from './storage.js';
import express from 'express';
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
app.use('/api', rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: 'draft-7', legacyHeaders: false }));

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

async function tornGet(path) {
  if (!TORN_API_KEY) {
    const error = new Error('Torn API key has not been configured on the backend.');
    error.status = 503;
    throw error;
  }
  const url = new URL(`https://api.torn.com/v2/${path}`);
  url.searchParams.set('key', TORN_API_KEY);
  const response = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
  const body = await response.text();
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    const rateLimited = response.status === 429 || /too many requests/i.test(body);
    const error = new Error(rateLimited
      ? 'Torn API rate limit reached. Please wait a minute before refreshing inventory.'
      : `Torn API returned a non-JSON response (HTTP ${response.status}).`);
    error.status = rateLimited ? 429 : 502;
    throw error;
  }
  if (!response.ok || data.error) {
    const rateLimited = response.status === 429 || /too many requests/i.test(data.error?.error || '');
    const error = new Error(rateLimited
      ? 'Torn API rate limit reached. Please wait a minute before refreshing inventory.'
      : (data.error?.error || `Torn API returned HTTP ${response.status}`));
    error.status = rateLimited ? 429 : 502;
    throw error;
  }
  return data;
}

app.get('/api/market/:itemId', async (req, res, next) => {
  try {
    const itemId = String(req.params.itemId);
    if (!/^\d{1,8}$/.test(itemId)) return res.status(400).json({ error: 'Item ID must be numeric.' });
    const key = `market:${itemId}`;
    const cacheKey = `price_cache:${key}`;
    const ttl = 30_000;
    const central = (await readCurrentPrices(Number(itemId))).find(row => row.source === 'market');
    if (central?.payload && central.expires_at && new Date(central.expires_at).getTime() > Date.now())
      return res.json({ ...central.payload, cached: true, central: true });
    let cached = cache.get(key);
    if (!cached) {
      const saved = await readState(cacheKey);
      if (saved?.data && Number.isFinite(Number(saved.at))) {
        cached = { at: Number(saved.at), data: saved.data };
        cache.set(key, cached);
      }
    }
    if (cached && Date.now() - cached.at < ttl) return res.json({ ...cached.data, cached: true });

    try {
      const data = await tornGet(`market/${itemId}/itemmarket`);
      const result = { ...data, cached: false, fetchedAt: new Date().toISOString() };
      const market = data.itemmarket ?? data.market?.itemmarket ?? data;
      const marketPrice = lowestListingPrice(market.listings);
      await saveCurrentPrice(Number(itemId),'market',marketPrice,result,marketPrice ? 30_000 : 30_000);
      const entry = { at: Date.now(), data: result };
      cache.set(key, entry);
      await saveState(cacheKey, entry);
      return res.json(result);
    } catch (error) {
      if (cached?.data) return res.json({ ...cached.data, cached: true, stale: true });
      throw error;
    }
  } catch (error) { next(error); }
});


const centralPriceRefreshes = new Map();
function lowestListingPrice(listings) {
  const prices = (Array.isArray(listings) ? listings : []).map(x => Number(x?.price)).filter(x => Number.isFinite(x) && x > 0);
  return prices.length ? Math.min(...prices) : null;
}
app.get('/api/prices/:itemId', async (req, res, next) => {
  try {
    const itemId = Number(req.params.itemId);
    if (!Number.isSafeInteger(itemId) || itemId < 1 || itemId > 99999999) return res.status(400).json({error:'Item ID must be numeric.'});
    if (!await initStorage()) return res.status(503).json({error:'Central pricing database is unavailable.'});
    const key = String(itemId);
    let rows = await readCurrentPrices(itemId);
    const bySource = Object.fromEntries(rows.map(row => [row.source,row]));
    const due = source => !bySource[source] || (bySource[source].expires_at && new Date(bySource[source].expires_at).getTime() <= Date.now());
    const refresh = async () => {
      const jobs = [];
      if (due('market')) jobs.push((async () => {
        try {
          const payload = await tornGet('market/' + itemId + '/itemmarket');
          const market = payload.itemmarket ?? payload.market?.itemmarket ?? payload;
          const price = lowestListingPrice(market.listings);
          await saveCurrentPrice(itemId,'market',price,{...payload, fetchedAt:new Date().toISOString()},price ? 30_000 : 30_000);
        } catch (error) {
          if (!bySource.market) throw error;
          console.warn('[central-pricing] Market refresh failed for '+itemId+': '+String(error.message||error).slice(0,160));
        }
      })());
      if (due('bazaar')) jobs.push((async () => {
        try {
          const response = await fetch('https://weav3r.dev/api/marketplace/' + itemId + '?limit=10',{headers:{accept:'application/json'},signal:AbortSignal.timeout(15000)});
          const body = await response.text();
          let payload; try { payload=JSON.parse(body); } catch { throw new Error('Bazaar provider returned non-JSON data.'); }
          if (!response.ok || !Array.isArray(payload?.listings)) throw new Error('Bazaar provider unavailable (HTTP '+response.status+').');
          const price = lowestListingPrice(payload.listings);
          await saveCurrentPrice(itemId,'bazaar',price,{...payload,fetchedAt:new Date().toISOString()},price ? 150_000 : 30_000);
        } catch (error) {
          if (!bySource.bazaar) throw error;
          console.warn('[central-pricing] Bazaar refresh failed for '+itemId+': '+String(error.message||error).slice(0,160));
        }
      })());
      await Promise.allSettled(jobs);
    };
    if ((due('market') || due('bazaar')) && !centralPriceRefreshes.has(key)) {
      const pending=refresh().finally(()=>centralPriceRefreshes.delete(key));
      centralPriceRefreshes.set(key,pending);
      await pending;
    } else if (centralPriceRefreshes.has(key)) await centralPriceRefreshes.get(key);
    rows=await readCurrentPrices(itemId);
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
app.get('/api/bazaar/:itemId', async (req, res, next) => {
  try {
    const itemId = String(req.params.itemId);
    if (!/^\d{1,8}$/.test(itemId)) return res.status(400).json({ error: 'Item ID must be numeric.' });
    const key = `bazaar:${itemId}`;
    const cacheKey = `price_cache:${key}`;
    const ttl = 150_000;
    const central = (await readCurrentPrices(Number(itemId))).find(row => row.source === 'bazaar');
    if (central?.payload && central.expires_at && new Date(central.expires_at).getTime() > Date.now())
      return res.json({ ...central.payload, cached: true, central: true });
    let cached = cache.get(key);
    if (!cached) {
      const saved = await readState(cacheKey);
      if (saved?.data && Number.isFinite(Number(saved.at))) {
        cached = { at: Number(saved.at), data: saved.data };
        cache.set(key, cached);
      }
    }
    if (cached && Date.now() - cached.at < ttl) return res.json({ ...cached.data, cached: true });

    try {
      const response = await fetch(`https://weav3r.dev/api/marketplace/${encodeURIComponent(itemId)}?limit=10`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(15_000)
      });
      const data = await response.json();
      if (!response.ok || !Array.isArray(data?.listings)) {
        const error = new Error('Bazaar price provider returned an unavailable response.');
        error.status = response.status === 429 ? 429 : 502;
        throw error;
      }
      const result = { listings: data.listings, dataTime: data.dataTime ?? null, cached: false, fetchedAt: new Date().toISOString() };
      const bazaarPrice = lowestListingPrice(data.listings);
      await saveCurrentPrice(Number(itemId),'bazaar',bazaarPrice,result,bazaarPrice ? 150_000 : 30_000);
      const entry = { at: Date.now(), data: result };
      cache.set(key, entry);
      await saveState(cacheKey, entry);
      return res.json(result);
    } catch (error) {
      if (cached?.data) return res.json({ ...cached.data, cached: true, stale: true });
      throw error;
    }
  } catch (error) { next(error); }
});

// Persist completed sale observations separately from the accounting ledger.
app.get('/api/sales-history', async (_req, res, next) => {
  try {
    const saved = await readState('actual-sales-history-v1');
    const sales = Array.isArray(saved?.sales) ? saved.sales : [];
    const grouped = new Map();
    for (const sale of sales) {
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
      const marketFee = sale.channel === 'Abroad' ? 0 : gross * 0.05;
      const anonymousFee = sale.channel !== 'Abroad' && sale.anonymous === true && gross > 1000000 ? gross * 0.10 : 0;
      byId.set(saleId, {
        saleId, itemId, quantity, unitPrice, date:date.toISOString(),
        channel:sale.channel === 'Abroad' ? 'Abroad' : 'Market/Bazaar',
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
    const [logs, stats, sync] = await Promise.all([
      readLogs({from,to,types,limit}),
      getLogBankStats(),
      readState('central-log-bank-v1')
    ]);
    res.set('Cache-Control','no-store');
    res.json({logs,stats,sync:sync || null,source:'postgresql'});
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
    if (!sync?.backfillComplete) return res.status(503).json({error:'Central activity history is still being imported. No partial log results were returned.'});
    if (sync.lastError) return res.status(503).json({error:'Central activity log ingestion needs attention: '+sync.lastError});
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

// Server-side sampling continues while the service is running, even with the browser closed.
let trackedIds = [...new Set((process.env.TRACKED_ITEM_IDS || '').split(',')
  .map(x => Number(x.trim())).filter(x => Number.isSafeInteger(x) && x > 0))].slice(0, 8);
let sampling = false;
async function samplePrices() {
  if (sampling || !trackedIds.length || !process.env.DATABASE_URL) return;
  sampling = true;
  try {
    await initStorage();
    for (const id of trackedIds) {
      try {
        const rows = await readCurrentPrices(id);
        const current = Object.fromEntries(rows.map(row => [row.source,row]));
        const isDue = source => !current[source] ||
          (current[source].expires_at && new Date(current[source].expires_at).getTime() <= Date.now());
        if (isDue('market')) {
          try {
            const data = await tornGet('market/' + id + '/itemmarket');
            const market = data.itemmarket ?? data.market?.itemmarket ?? data;
            const prices = (Array.isArray(market.listings) ? market.listings : [])
              .map(x => Number(x.price)).filter(x => Number.isFinite(x) && x > 0);
            await saveCurrentPrice(id,'market',prices.length ? Math.min(...prices) : null,
              {...data,fetchedAt:new Date().toISOString()},30_000);
          } catch { console.warn('[price-sampler] Market refresh unavailable for item ' + id); }
        }
        if (isDue('bazaar')) {
          try {
            const response = await fetch('https://weav3r.dev/api/marketplace/' + id + '?limit=10', {
              headers: {accept:'application/json'}, signal: AbortSignal.timeout(15000)
            });
            const data = await response.json();
            if (!response.ok || !Array.isArray(data?.listings)) throw new Error('Bazaar provider unavailable');
            const prices = data.listings.map(x => Number(x.price)).filter(x => Number.isFinite(x) && x > 0);
            await saveCurrentPrice(id,'bazaar',prices.length ? Math.min(...prices) : null,
              {...data,fetchedAt:new Date().toISOString()},prices.length ? 150_000 : 30_000);
          } catch { console.warn('[price-sampler] Bazaar refresh unavailable for item ' + id); }
        }
      } catch { console.warn('[price-sampler] Database unavailable; will retry.'); }
    }
  } finally { sampling = false; }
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
      if(!id||id.length>100||!type||type.length>100||!validDate(date)||!['success','failure'].includes(outcome)||
         !Number.isFinite(cash)||cash<0||!Number.isFinite(expenses)||expenses<0) throw new Error('An individual crime record has invalid fields.');
      const rewards=Array.isArray(x.rewards)?x.rewards.slice(0,100).map(r=>{
        const name=String(r?.name||'').trim(),quantity=Number(r?.quantity||1),value=Number(r?.marketValue||0);
        if(!name||name.length>120||!Number.isSafeInteger(quantity)||quantity<1||!Number.isFinite(value)||value<0) throw new Error('An item reward has invalid fields.');
        return {name,quantity,marketValue:value};
      }):[];
      return {id,crimeType:type,date:new Date(date).toISOString(),outcome,cashReward:cash,expenses,rewards,notes:String(x.notes||'').slice(0,1000),createdAt:String(x.createdAt||new Date().toISOString())};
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
  if (Array.isArray(payload?.log)) return payload.log;
  if (payload?.log && typeof payload.log === 'object') return Object.values(payload.log);
  return [];
}
async function syncCentralLogBank() {
  if (centralLogSyncBusy || !TORN_API_KEY) return;
  centralLogSyncBusy = true;
  try {
    if (!await initStorage()) return;
    const now = Math.floor(Date.now()/1000);
    const boundary = Math.floor(Date.parse('2026-12-29T00:00:00Z')/1000);
    let state = await readState('central-log-bank-v1') || {};
    // Version 2 replays the existing history window without deleting anything.
    // Existing IDs are retained; the database's primary key makes the replay safe.
    if (state.schemaVersion !== 2) {
      state = {
        ...state,
        schemaVersion: 2,
        backfillTo: now,
        backfillComplete: false,
        backfillNextQuery: null,
        backfillFetched: 0,
        backfillStartedAt: new Date().toISOString(),
        liveNextQuery: null,
        lastError: null
      };
    }
    if (!Number.isSafeInteger(Number(state.backfillTo))) state.backfillTo = now;

    // Drain one historical page at a time. Torn's next link (when supplied)
    // carries its exact cursor, avoiding timestamp-boundary gaps.
    if (!state.backfillComplete && state.backfillTo >= boundary) {
      const query = state.backfillNextQuery
        ? new URLSearchParams(state.backfillNextQuery)
        : new URLSearchParams({limit:'100',from:String(boundary),to:String(state.backfillTo)});
      const payload = await tornGet('user/log?' + query.toString());
      const entries = logEntriesFrom(payload);
      const inserted = await saveLogs(entries);
      const nextQuery = nextLogQuery(payload?._metadata?.links?.next);
      if (nextQuery) {
        state.backfillNextQuery = nextQuery;
        state.backfillCapped = true;
      } else {
        state.backfillNextQuery = null;
        const timestamps = entries.map(x=>Number(x?.timestamp)).filter(Number.isFinite);
        if (entries.length >= 100) {
          const oldest = Math.min(...timestamps);
          if (!Number.isFinite(oldest) || oldest >= state.backfillTo) {
            state.lastError = 'Backfill pagination did not advance; manual review required.';
          } else {
            state.backfillTo = oldest - 1;
            state.backfillCapped = true;
          }
        } else {
          state.backfillComplete = true;
          state.backfillCompletedAt = new Date().toISOString();
          state.backfillCapped = false;
        }
      }
      state.backfillFetched = Number(state.backfillFetched || 0) + entries.length;
      state.backfillInserted = Number(state.backfillInserted || 0) + inserted;
      state.backfillLastPageCount = entries.length;
    } else if (!state.backfillComplete) {
      state.backfillComplete = true;
      state.backfillCompletedAt = new Date().toISOString();
    }

    // Live ingestion also uses Torn's exact next cursor if the 100-record page
    // is full, so a busy activity window is drained rather than silently capped.
    const liveFrom = Math.max(boundary, now - 180);
    const liveQuery = state.liveNextQuery
      ? new URLSearchParams(state.liveNextQuery)
      : new URLSearchParams({limit:'100',from:String(liveFrom),to:String(now)});
    const livePayload = await tornGet('user/log?' + liveQuery.toString());
    const liveEntries = logEntriesFrom(livePayload);
    const liveInserted = await saveLogs(liveEntries);
    state.liveNextQuery = nextLogQuery(livePayload?._metadata?.links?.next);
    state.liveFrom = liveFrom;
    state.lastSuccess = new Date().toISOString();
    state.liveFetched = liveEntries.length;
    state.liveInserted = liveInserted;
    state.liveCapped = Boolean(state.liveNextQuery);
    state.lastError = null;
    await saveState('central-log-bank-v1',state);
    if (state.liveCapped) console.warn('[central-log-bank] Live window has another page; it will be drained on the next poll.');
  } catch(error) {
    try {
      const state = await readState('central-log-bank-v1') || {};
      state.lastError = String(error.message || error).slice(0,240);
      state.lastAttempt = new Date().toISOString();
      await saveState('central-log-bank-v1',state);
    } catch {}
    console.warn('[central-log-bank] Sync failed: '+String(error.message || error).slice(0,180));
  } finally {
    centralLogSyncBusy = false;
  }
}

app.listen(PORT, '0.0.0.0', () => console.log(`Torn Trading HQ API listening on ${PORT}`));
setTimeout(() => { void syncCentralLogBank(); }, 3000).unref();
setInterval(() => { void syncCentralLogBank(); }, 10_000).unref();
