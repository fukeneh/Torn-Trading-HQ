(() => {
  const API="https://torn-trading-hq-api.onrender.com";
  const nav=document.querySelector("main.wrap nav");
  const navigation=document.getElementById("sectionNavigation");
  const main=document.querySelector("main.wrap");
  if(!nav||!navigation||!main||document.getElementById("crime-tracker"))return;
  // Main navigation is a select menu; register Crime Tracker as an option
  // rather than appending the obsolete button-based tab control.
  if(![...navigation.options].some(option=>option.value==="crime-tracker")){
    const option=document.createElement("option");
    option.value="crime-tracker";option.textContent="Crime Tracker";
    navigation.appendChild(option);
  }
  const section=document.createElement("section");
  section.id="crime-tracker";section.className="tab";
  section.innerHTML=`
  <style>
    #crimeRows tr.failure-row td { color:#f97316 !important; }
    #crimeRows tr.failure-row { background:rgba(249,115,22,.08); }
    #crimeRows tr.critical-row td { color:#dc2626 !important; }
    #crimeRows tr.critical-row { background:rgba(220,38,38,.07); }
    #crime-tracker .metric.orange { color:#f97316 !important; }
    #crimeRows .consequence-check { color:#16a34a !important;font-weight:800;text-align:center;font-size:18px; }
    #crimeRows .consequence-none { color:#64748b !important;text-align:center; }
  </style>
  <div class="section"><div class="row"><h2>Crime Tracker</h2><span class="small" id="crimeSaveStatus">Loading saved crime history…</span></div>
   <div class="grid" style="grid-template-columns:repeat(3,minmax(0,1fr));gap:8px">
    <div class="card"><div class="metric-label">Total attempts</div><div class="metric" id="crimeAttempts">0</div></div>
    <div class="card"><div class="metric-label">Successful attempts</div><div class="metric green" id="crimeSuccesses">0</div></div>
    <div class="card"><div class="metric-label">Success rate</div><div class="metric green" id="crimeSuccessRate">—</div></div>
    <div class="card" style="grid-column:1 / -1;min-width:0"><div class="metric-label">Individual net profit</div><div class="metric" id="crimeNetProfit" style="font-size:clamp(18px,5vw,30px);white-space:normal;overflow-wrap:anywhere;line-height:1.25">$0</div></div>
    <div class="card"><div class="metric-label">Failed attempts</div><div class="metric orange" id="crimeFailures">0</div></div>
    <div class="card"><div class="metric-label">Failure rate</div><div class="metric orange" id="crimeFailureRate">—</div></div>
    <div class="card" style="background:rgba(220,38,38,.12);border-color:rgba(220,38,38,.55)"><div class="metric-label" style="color:#ef4444">Critical fails with consequences</div><div class="metric red" id="crimeCriticalFails">0</div><div class="small" id="crimeCriticalBreakdown">Injury / hospital: 0 · Jail: 0</div></div>
   </div>
   <div class="card" style="margin:12px 0"><div class="row"><div><strong>Automatic Torn crime import</strong><div class="small" id="crimeAutoStatus">Connecting to Torn activity logs…</div></div><button class="btn" type="button" id="crimeSyncNow">Sync now</button></div><div class="small">Displays previously collected Torn crime logs and keeps collecting new logs from activation onward. It does not backfill older Torn history. Manually entered and previously saved crime records are preserved.</div></div>
   <div class="controls" style="margin-bottom:14px"><button class="btn primary" data-crime-view="individual">Individual Crimes</button><button class="btn" data-crime-view="organized">Organized Crimes</button><button class="btn" data-crime-view="stats">Crime Statistics</button><button class="btn" id="crimeExport">Export Excel-compatible CSV</button></div>
   <details class="dashboard-accordion" style="margin:12px 0"><summary>Found supply packs — used</summary>
    <p class="small">Uses the existing Supply Packs found-and-opened counts. Values below are current market estimates, not reward values or historical sale proceeds.</p>
    <button class="btn" type="button" id="crimePackRefresh">Refresh market values</button>
    <div id="crimePackStatus" class="small"></div>
    <div class="tablewrap"><table><thead><tr><th>Pack</th><th>Found and opened</th><th>Current market / pack</th><th>Estimated value used</th></tr></thead><tbody id="crimePackRows"></tbody></table></div>
    <div class="metric-label">Total estimated value used</div><div class="metric" id="crimePackTotal">—</div>
   </details>
   <div id="crimeIndividualPanel">
    <h2>Individual Crime History</h2>
    <div class="tablewrap"><table><thead><tr><th>Date</th><th>Crime</th><th>Outcome</th><th>Injury / hospital</th><th>Jail</th><th>Cash</th><th>Item rewards</th><th>Expenses</th><th>Net result</th><th></th></tr></thead><tbody id="crimeRows"></tbody></table></div>
    <div class="empty" id="crimeEmpty">No individual crime attempts recorded yet.</div>
   </div>
   <div id="crimeOrganizedPanel" hidden>
    <h2>Organized Crime Record</h2>
    <p class="small">Faction-level reporting only. OC rewards and member allocations are deliberately excluded from all personal financial calculations.</p>
    <div class="formgrid">
     <div class="field"><label for="ocType">Organized Crime type</label><input id="ocType" maxlength="100" placeholder="Crime type"></div>
     <div class="field"><label for="ocDate">Completion date</label><input id="ocDate" type="datetime-local"></div>
     <div class="field"><label for="ocOutcome">Outcome</label><select id="ocOutcome"><option value="success">Success</option><option value="failure">Failure</option><option value="pending">Pending</option></select></div>
     <div class="field"><label for="ocMembers">Members (comma separated)</label><input id="ocMembers" placeholder="Player 1, Player 2"></div>
     <div class="field"><label for="ocFactionCash">Faction cash reward ($)</label><input id="ocFactionCash" type="number" min="0" value="0"></div>
     <div class="field"><label for="ocLosses">Faction losses ($)</label><input id="ocLosses" type="number" min="0" value="0"></div>
     <div class="field"><label for="ocItems">Faction item rewards / notes</label><input id="ocItems" maxlength="1000"></div>
     <div class="field"><label for="ocAllocations">Member allocations (Member:Amount, comma separated)</label><input id="ocAllocations" placeholder="Player 1:500000, Player 2:500000"></div>
     <div class="field"><label for="ocNotes">Notes</label><input id="ocNotes" maxlength="1000"></div>
    </div>
    <div class="controls" style="margin:12px 0"><button class="btn primary" id="ocAdd">Save Organized Crime</button></div>
    <div class="tablewrap"><table><thead><tr><th>Date</th><th>Crime</th><th>Outcome</th><th>Members</th><th>Faction cash</th><th>Losses</th><th>Allocated / paid</th><th></th></tr></thead><tbody id="ocRows"></tbody></table></div>
    <div class="empty" id="ocEmpty">No Organized Crimes recorded yet.</div>
   </div>
   <div id="crimeStatsPanel" hidden><h2>Crime Statistics</h2><div id="crimeStats"></div><p class="small">Item reward market value is reported separately from cash earned. Only individual crime cash, item values and expenses are included in this crime report; Organized Crime remains faction-only.</p></div>
  </div>`;
  main.appendChild(section);
  let crimePackBusy=false;
  async function refreshCrimePackValues(){
    if(crimePackBusy)return;
    const rows=window.getSupplyFoundOpenedByType?.();
    const body=document.getElementById("crimePackRows"),status=document.getElementById("crimePackStatus"),total=document.getElementById("crimePackTotal");
    if(!body||!status||!total)return;
    if(!rows){status.textContent="Supply Packs data is not ready yet.";return;}
    crimePackBusy=true;status.textContent="Loading current pack market prices…";
    let sum=0,missing=0;
    try{
      const priced=await Promise.all(rows.map(async row=>{
        let price=null;
        try{
          const response=await fetch(API+"/api/market/"+encodeURIComponent(row.itemId),{cache:"no-store"});
          if(response.ok){
            const data=await response.json(),market=data?.itemmarket??data?.market?.itemmarket??data;
            const prices=(Array.isArray(market?.listings)?market.listings:[]).map(x=>Number(x?.price)).filter(x=>Number.isFinite(x)&&x>0);
            if(prices.length)price=Math.min(...prices);
          }
        }catch(_){}
        return {...row,price};
      }));
      const escText=v=>String(v).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
      const dollars=n=>"$"+Math.round(n).toLocaleString("en-CA");
      body.innerHTML=priced.map(row=>{
        if(row.price===null)missing++;else sum+=row.price*row.foundOpened;
        return "<tr><td>"+escText(row.item)+"</td><td>"+row.foundOpened+"</td><td>"+(row.price===null?"Unavailable":dollars(row.price))+"</td><td>"+(row.price===null?"—":dollars(row.price*row.foundOpened))+"</td></tr>";
      }).join("");
      total.textContent=missing?"Partial: "+dollars(sum):dollars(sum);
      status.textContent=missing?"Some market prices are unavailable.":"Current market estimate · "+new Date().toISOString().slice(0,19).replace("T"," ")+" UTC";
    }finally{crimePackBusy=false;}
  }
  document.getElementById("crimePackRefresh").addEventListener("click",()=>void refreshCrimePackValues());
  section.querySelector("details").addEventListener("toggle",e=>{if(e.target.open)void refreshCrimePackValues();});
  let individual=[],organized=[],activeView="individual",crimeSyncBusy=false,crimeSyncRetryAfter=0;
  const CRIME_START_KEY="tornTradingHQ.crimeTrackingStartedAt.v1";
  let crimeTrackingStartedAt=0;
  try{crimeTrackingStartedAt=Math.max(0,Number(localStorage.getItem(CRIME_START_KEY))||0);}catch(_){}
  const $=id=>document.getElementById(id), money=n=>"$"+(Number(n)||0).toLocaleString(undefined,{maximumFractionDigits:0});
  const CRIME_LOG_TYPES=[9010,9015,9020,9150,9155,9158,217,218,219];
  function nestedValue(source,keys,depth=0){
    if(!source||typeof source!=="object"||depth>4)return null;
    for(const [key,value] of Object.entries(source)){
      if(keys.includes(key.toLowerCase())&&value!==null&&value!==undefined&&value!==""){
        const n=Number(value);if(Number.isFinite(n))return n;
      }
    }
    for(const value of Object.values(source)){
      if(value&&typeof value==="object"){const found=nestedValue(value,keys,depth+1);if(found!==null)return found;}
    }
    return null;
  }
  function nestedText(source,keys,depth=0){
    if(!source||typeof source!=="object"||depth>4)return "";
    for(const [key,value] of Object.entries(source))if(keys.includes(key.toLowerCase())&&typeof value==="string"&&value.trim())return value.trim();
    for(const value of Object.values(source))if(value&&typeof value==="object"){const found=nestedText(value,keys,depth+1);if(found)return found;}
    return "";
  }
  let crimeCataloguePromise=null;
  async function getCrimeCatalogue(){
    if(!crimeCataloguePromise)crimeCataloguePromise=fetch(API+"/api/items",{cache:"no-store"}).then(r=>{if(!r.ok)throw new Error("Torn item catalogue unavailable.");return r.json();}).then(p=>{const raw=p?.items??p?.torn?.items??[];const list=Array.isArray(raw)?raw:Object.entries(raw||{}).map(([id,x])=>({id:x?.id??Number(id),...(x||{})}));return new Map(list.filter(x=>x?.id&&x?.name).map(x=>[String(x.id),x]));}).catch(e=>{crimeCataloguePromise=null;throw e;});
    return crimeCataloguePromise;
  }
  function parseCrimeLogs(logs,catalogue){
    const grouped=new Map(), byOutcomeId=new Map(), byTimestamp=new Map(), pendingHospitalLogs=[];
    for(const log of logs){
      const details=log.details&&typeof log.details==="object"?log.details:{};
      const category=Number(log.log?.id??log.log??log.type?.id??log.type??details.id)||0;
      const title=String(log.title??details.title??log.data?.title??"");
      const categoryName=String(details.category??log.category??"");
      const criticalTitle=/crime\s+critical\s+fail/i.test(title)||/crime\s+critical\s+fail/i.test(categoryName)||/\bcritically\s+failed\b/i.test(title)||/\bcritically\s+failed\b/i.test(categoryName)||category===219;
      const failureTitle=/crime\s+fail/i.test(title)||/crime\s+fail/i.test(categoryName)||category===218;
      const successTitle=/crime\s+success/i.test(title)||/crime\s+success/i.test(categoryName)||category===217;
      const data=log.data&&typeof log.data==="object"?log.data:(details.data&&typeof details.data==="object"?details.data:details);
      const timestamp=Number(log.timestamp)||0;
      const outcomeId=String(data.outcome??"").trim();
      // Hospitalisation is a separate Torn log entry. Defer matching until all
      // crime records have been read because the bank is returned newest-first.
      if(/hospital|sent to the hospital/i.test(title) && !criticalTitle){
        pendingHospitalLogs.push({log,outcomeId,timestamp});
        continue;
      }
      if(!CRIME_LOG_TYPES.includes(category)&&!criticalTitle&&!failureTitle&&!successTitle)continue;
      if(!timestamp)continue;
      const outcome=criticalTitle||[9155,9158].includes(category)?"critical":failureTitle||category===9150?"failure":"success";
      const action=nestedText(data,["crime_action","crime_name","crime","crime_type","crimetype","name"])||"Individual Crime";
      const nerve=nestedValue(data,["nerve"])||0;
      // Torn's data.outcome is the unique crime outcome ID shared by its
      // cash, item-gain and failure log entries. Timestamps may differ.
      const key=[outcomeId||timestamp,action,nerve,outcome].join("|");
      if(!grouped.has(key)){
        const entry={timestamp,action,nerve,outcome,outcomeId,ids:[],criticalReason:null,injuryHospital:false,hospitalized:false,jailed:false,lifeLost:false,lifeLostAmount:0,cash:0,itemGains:{}};
        grouped.set(key,entry);
        if(outcomeId)byOutcomeId.set(outcomeId,entry);
        byTimestamp.set(String(timestamp),entry);
      }
      const entry=grouped.get(key);
      entry.timestamp=Math.min(entry.timestamp,timestamp);
      entry.ids.push(String(log.id||""));
      if(category===9155||/\b(jail|jailed|going to jail)\b/i.test(title+" "+categoryName)){entry.jailed=true;entry.criticalReason="Jail";}
      if(/\b(hospital|hospitalized|hospitalised|going to the hospital)\b/i.test(title+" "+categoryName)){entry.injuryHospital=true;entry.hospitalized=true;entry.criticalReason="Hospital";}
      if(category===9158||/\b(injur|injured)\b/i.test(title+" "+categoryName)){entry.injuryHospital=true;if(!entry.criticalReason)entry.criticalReason="Injury";}
      const lifeLossMatch=(title+" "+categoryName).match(/(?:losing|lost)\s+([\d,]+)\s+life/i);
      if(lifeLossMatch){entry.lifeLost=true;entry.lifeLostAmount=Math.max(entry.lifeLostAmount,Number(lifeLossMatch[1].replace(/,/g,""))||0);}
      if(category===9015){
        const amount=nestedValue(data,["money_gained","cash_reward","money_reward","money_gain"]);
        if(amount!==null)entry.cash+=Math.max(0,amount);
      }
      if(category===9020&&data.items_gained&&typeof data.items_gained==="object"){
        for(const [itemId,quantity] of Object.entries(data.items_gained)){
          const qty=Number(quantity);
          if(Number.isSafeInteger(qty)&&qty>0)entry.itemGains[itemId]=(entry.itemGains[itemId]||0)+qty;
        }
      }
    }
    for(const pending of pendingHospitalLogs){
      const linked=(pending.outcomeId&&byOutcomeId.get(pending.outcomeId))||byTimestamp.get(String(pending.timestamp));
      if(linked){
        linked.injuryHospital=true;linked.hospitalized=true;linked.criticalReason="Hospital";
        linked.ids.push(String(pending.log.id||""));
      }
    }
    return [...grouped.values()].map(entry=>{
      const ids=entry.ids.filter(Boolean).sort();
      const itemSummary=Object.entries(entry.itemGains).map(([id,qty])=>"item #"+id+" × "+qty).join(", ");
      const outcomeLabel=entry.outcome==="success"?"Success":entry.outcome==="critical"?"Critical fail":"Failure";
      return {
        id:"torn-log-"+(entry.outcomeId||ids[0]||[entry.timestamp,entry.action,entry.nerve,entry.outcome].join("-")).slice(0,85),
        crimeType:entry.action.slice(0,100),
        date:new Date(entry.timestamp*1000).toISOString(),
        outcome:entry.outcome,
        criticalReason:entry.criticalReason,
        injuryHospital:entry.injuryHospital,
        hospitalized:entry.hospitalized,
        jailed:entry.jailed,
        cashReward:entry.cash,
        nerveSpent:entry.nerve,
        expenses:0,
        sourceLogIds:ids,
        outcomeId:entry.outcomeId||null,
        rewards:Object.entries(entry.itemGains).map(([itemId,quantity])=>{
          const item=catalogue?.get(String(itemId));
          return {name:item?.name||("Torn item #"+itemId),quantity,marketValue:null,itemId:Number(itemId)};
        }),
        notes:"Automatically grouped from Torn crime logs ("+ids.join(", ")+") · "+outcomeLabel+" · nerve "+entry.nerve+(itemSummary?" · item IDs: "+itemSummary:""),
        createdAt:new Date().toISOString()
      };
    });
  }
  async function syncCrimeLogs(){
    if(crimeSyncBusy||Date.now()<crimeSyncRetryAfter)return;
    crimeSyncBusy=true;
    const button=$("crimeSyncNow"),status=$("crimeAutoStatus");
    if(button)button.disabled=true;
    if(status)status.textContent="Checking central Log Bank…";
    let requestTimer;
    try{
      const statusController=new AbortController();
      requestTimer=setTimeout(()=>statusController.abort(),15000);
      const statusResponse=await fetch(API+"/api/log-bank/status",{cache:"no-store",signal:statusController.signal});
      const bankStatus=await statusResponse.json();
      clearTimeout(requestTimer);requestTimer=null;
      if(!statusResponse.ok)throw new Error(bankStatus.details||bankStatus.error||"Crime log status request failed");
      if(bankStatus.source!=="postgresql")throw new Error("Central activity log bank returned an invalid status.");
      const activation=Number(bankStatus.sync?.forwardOnlyActivatedAt);
      if(!Number.isSafeInteger(activation)||activation<=0)throw new Error("Forward-only crime tracking is activating; try again shortly.");
      crimeTrackingStartedAt=activation;
      try{localStorage.setItem(CRIME_START_KEY,String(activation));}catch(_){}
      render();
      const versionKey="tornTradingHQ.crimeLogBankVersion.v1";
      let lastVersion=null;
      try{lastVersion=localStorage.getItem(versionKey);}catch(_){}
      if(bankStatus.version&&lastVersion===bankStatus.version){
        if(status)status.textContent="No new central log records · saved crime history retained · synced "+new Date().toLocaleTimeString();
        return;
      }
      // Fetch the full stored history only when the central bank has changed.
      // The status check is a lightweight MAX(stored_at) query, not a log scan.
      const params=new URLSearchParams({limit:"5000",stats:"0"});
      const controller=new AbortController();
      requestTimer=setTimeout(()=>controller.abort(),15000);
      const response=await fetch(API+"/api/log-bank?"+params.toString(),{cache:"no-store",signal:controller.signal});
      const payload=await response.json();
      clearTimeout(requestTimer);requestTimer=null;
      if(!response.ok)throw new Error(payload.details||payload.error||"Crime log request failed");
      if(payload.source!=="postgresql"||!Array.isArray(payload.logs))throw new Error("Central activity log bank returned an invalid response.");
      payload.sync=bankStatus.sync;
      let catalogue=null;
      try{catalogue=await getCrimeCatalogue();}catch(_){/* Keep item IDs visible if catalogue lookup is unavailable. */}
      const eligibleLogs=payload.logs.filter(l=>Number(l.timestamp)>=activation);
      const parsed=parseCrimeLogs(eligibleLogs,catalogue);
      const criticalLogs=eligibleLogs.filter(l=>[9155,9158,219].includes(Number(l.log?.id??l.log??l.type?.id??l.type??l.details?.id))||/crime\s+critical\s+fail|\bcritically\s+failed\b/i.test(String(l.title??l.details?.title??"")));
      const criticalCount=parsed.filter(x=>x.outcome==="critical").length;
      // Price each distinct reward using the current Torn Market quote, then
      // store the total value for that reward line (quantity × unit price).
      const existingById=new Map(individual.map(x=>[String(x.id),x]));
      const existingLogIds=x=>new Set([...(Array.isArray(x?.sourceLogIds)?x.sourceLogIds:[]),...(String(x?.notes||"").match(/[A-Za-z0-9]{20}/g)||[])]);
      for(const record of parsed){
        let prior=existingById.get(String(record.id));
        if(!prior&&record.sourceLogIds?.length)prior=individual.find(x=>String(x.id||"").startsWith("torn-log-")&&[...existingLogIds(x)].some(id=>record.sourceLogIds.includes(id)));
        for(const reward of record.rewards||[]){
          const saved=(prior?.rewards||[]).find(r=>Number(r.itemId)===Number(reward.itemId));
          if(saved&&Number(saved.unitMarketPrice)>0){
            reward.unitMarketPrice=Number(saved.unitMarketPrice);
            reward.marketValue=Number(saved.marketValue)>0?Number(saved.marketValue):Number(saved.unitMarketPrice)*reward.quantity;
          }
        }
      }
      const itemIds=[...new Set(parsed.flatMap(x=>(x.rewards||[]).filter(r=>!(Number(r.unitMarketPrice)>0)).map(r=>r.itemId).filter(Boolean)))];
      const marketPrices=new Map();
      let priceCursor=0;
      async function priceWorker(){
        while(priceCursor<itemIds.length){
          const itemId=itemIds[priceCursor++];
          try{
            const response=await fetch(API+"/api/market/"+encodeURIComponent(itemId),{cache:"no-store"});
            if(!response.ok)continue;
            const priceData=await response.json();
            const market=priceData?.itemmarket??priceData?.market?.itemmarket??priceData;
            const listings=Array.isArray(market?.listings)?market.listings:[];
            const prices=listings.map(x=>Number(x?.price)).filter(x=>Number.isFinite(x)&&x>0);
            if(prices.length)marketPrices.set(String(itemId),Math.min(...prices));
          }catch(_){/* Missing market data remains explicitly unvalued. */}
        }
      }
      await Promise.all(Array.from({length:Math.min(4,itemIds.length)},()=>priceWorker()));
      for(const record of parsed)for(const reward of record.rewards||[]){
        const unit=marketPrices.get(String(reward.itemId));
        reward.unitMarketPrice=unit??null;
        reward.marketValue=unit===undefined?null:unit*reward.quantity;
      }
      // Upgrade previously imported records by their shared Torn log IDs.
      // Preserve manual records and all unrelated history/financial fields.
      const logIdsFrom=x=>new Set([...(Array.isArray(x?.sourceLogIds)?x.sourceLogIds:[]),...(String(x?.notes||"").match(/[A-Za-z0-9]{20}/g)||[])]);
      let changed=false,newCount=0,upgradedCount=0;
      for(const record of parsed){
        const incomingIds=new Set(record.sourceLogIds||[]);
        let existing=individual.find(x=>String(x.id)===String(record.id));
        if(!existing&&incomingIds.size){
          existing=individual.find(x=>String(x.id||"").startsWith("torn-log-")&&[...logIdsFrom(x)].some(id=>incomingIds.has(id)));
        }
        if(existing){
          if(Number(record.nerveSpent)>0 && Number(existing.nerveSpent)!==Number(record.nerveSpent)){existing.nerveSpent=record.nerveSpent;changed=true;}
          if(record.outcome==="critical" && existing.outcome!=="critical"){
            existing.outcome="critical";changed=true;upgradedCount++;
          }
          if(Number(record.lifeLostAmount)>Number(existing.lifeLostAmount||0)){existing.lifeLostAmount=record.lifeLostAmount;changed=true;}
          if(record.criticalReason && existing.criticalReason!==record.criticalReason){
            existing.criticalReason=record.criticalReason;changed=true;
          }
          for(const field of ["injuryHospital","hospitalized","jailed","lifeLost"]){
            if(record[field]===true&&existing[field]!==true){existing[field]=true;changed=true;}
          }
          if(!(existing.rewards||[]).length&&(record.rewards||[]).length){
            existing.rewards=record.rewards;
            existing.cashReward=record.cashReward;
            existing.outcomeId=record.outcomeId;
            existing.sourceLogIds=record.sourceLogIds;
            existing.notes=[existing.notes,record.notes].filter(Boolean).join(" · ");
            changed=true;upgradedCount++;
          }else if((existing.rewards||[]).some(r=>r.marketValue===null||r.marketValue===undefined)&&record.rewards.length){
            existing.rewards=record.rewards;
            existing.sourceLogIds=record.sourceLogIds;
            changed=true;upgradedCount++;
          }
        }else{
          individual.push(record);changed=true;newCount++;
        }
      }
      if(changed){
        individual.sort((a,b)=>Date.parse(a.date)-Date.parse(b.date));
        await persist();render();
      }
      try{if(bankStatus.version)localStorage.setItem(versionKey,bankStatus.version);}catch(_){}
      if(status){const syncNote=payload.sync?.lastError?" · Torn sync warning: "+payload.sync.lastError:(payload.sync?.forwardOnly?" · Forward-only tracking":"");status.textContent=payload.logs.length+" saved Torn log records checked (older records retained; new collection is forward-only) · "+criticalLogs.length+" critical log entries / "+criticalCount+" grouped critical fails · "+newCount+" new individual crime(s) imported · "+upgradedCount+" existing record(s) upgraded"+syncNote+" · synced "+new Date().toLocaleTimeString();}
    }catch(error){
      const message=error.name==="AbortError"?"Central Log Bank request timed out after 15 seconds":error.message;
      if(/quota|exceeded.*limit|limit.*exceeded/i.test(String(message)))crimeSyncRetryAfter=Date.now()+5*60_000;
      if(status)status.textContent="Log Bank import unavailable: "+message+" · Saved crime records remain safe.";
    }finally{clearTimeout(requestTimer);crimeSyncBusy=false;if(button)button.disabled=false;}
  }
  const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const localDate=()=>new Date().toISOString().slice(0,16);
  $("ocDate").value=localDate();
  function setStatus(s){$("crimeSaveStatus").textContent=s;}
  async function persist(){
    setStatus("Saving…");
    const r=await fetch(API+"/api/crimes",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({individual,organized})});
    const data=await r.json();if(!r.ok)throw new Error(data.error||"Save failed");
    setStatus("Saved to HQ database · "+new Date().toLocaleTimeString());
  }
  async function load(){
    try{const r=await fetch(API+"/api/crimes",{cache:"no-store"}),d=await r.json();if(!r.ok)throw new Error(d.error||"Load failed");individual=Array.isArray(d.individual)?d.individual:[];organized=Array.isArray(d.organized)?d.organized:[];render();setStatus("Loaded "+individual.length+" individual and "+organized.length+" OC record(s).");}
    catch(e){setStatus("Could not load crime history: "+e.message);}
  }
  function nerveSpent(x){
    const n=Number(x.nerveSpent??x.nerveCost??x.nerve);
    if(Number.isFinite(n)&&n>0)return n;
    const m=String(x.notes||"").match(/\bnerve\s+(\d+(?:\.\d+)?)/i);
    return m&&Number(m[1])>0?Number(m[1]):null;
  }
  function net(x){return Number(x.cashReward||0)+ (x.rewards||[]).reduce((s,r)=>s+Number(r.marketValue||0),0)-Number(x.expenses||0);}
  function render(){
    const countedIndividual=crimeTrackingStartedAt?individual.filter(x=>Date.parse(x.date)>=crimeTrackingStartedAt*1000):individual;
    const attempts=countedIndividual.length,success=countedIndividual.filter(x=>x.outcome==="success").length,netTotal=countedIndividual.reduce((s,x)=>s+net(x),0);
    
    const injuryHospitalCount=countedIndividual.filter(x=>x.injuryHospital===true||x.hospitalized===true||x.criticalReason==="Injury"||x.criticalReason==="Injury / hospital"||x.criticalReason==="Hospital").length;
    const jailCount=countedIndividual.filter(x=>x.jailed===true||x.criticalReason==="Jail").length;
    const lifeLostCount=countedIndividual.filter(x=>x.lifeLost===true||Number(x.lifeLostAmount)>0).length;
    const critical=countedIndividual.filter(x=>x.outcome==="critical"&&(x.injuryHospital===true||x.hospitalized===true||x.jailed===true||x.lifeLost===true||Number(x.lifeLostAmount)>0||["Jail","Injury","Injury / hospital","Hospital"].includes(x.criticalReason))).length;
    const failures=countedIndividual.filter(x=>x.outcome==="failure"||x.outcome==="critical").length;
    $("crimeCriticalFails").textContent=critical.toLocaleString();
    $("crimeCriticalBreakdown").textContent="Injury / hospital: "+injuryHospitalCount.toLocaleString()+" · Jail: "+jailCount.toLocaleString()+" · Life lost: "+lifeLostCount.toLocaleString();
    $("crimeSuccesses").textContent=success.toLocaleString();$("crimeFailures").textContent=failures.toLocaleString();$("crimeFailureRate").textContent=attempts?(failures/attempts*100).toFixed(1)+"%":"—";
    $("crimeAttempts").textContent=attempts.toLocaleString();$("crimeSuccessRate").textContent=attempts?(success/attempts*100).toFixed(1)+"%":"—";$("crimeNetProfit").textContent=money(netTotal);$("crimeNetProfit").className="metric "+(netTotal>=0?"green":"red");
    $("crimeRows").innerHTML=individual.slice().sort((a,b)=>Date.parse(b.date)-Date.parse(a.date)).map(x=>{
      const injury=x.injuryHospital===true||x.hospitalized===true||x.criticalReason==="Injury"||x.criticalReason==="Injury / hospital"||x.criticalReason==="Hospital";
      const jail=x.jailed===true||x.criticalReason==="Jail";
      return '<tr class="'+(x.outcome==="critical"?"critical-row":x.outcome==="failure"?"failure-row":"")+'"><td>'+new Date(x.date).toLocaleString(undefined,{timeZone:"UTC"})+" UTC"+'</td><td>'+esc(x.crimeType)+'</td><td>'+esc(x.outcome==='critical'?'Critical fail'+(x.criticalReason?' · '+x.criticalReason:''):x.outcome)+'</td><td class="'+(injury?"consequence-check":"consequence-none")+'" title="'+(x.hospitalized?"Hospitalised":injury?"Injury":"No injury / hospital log")+'">'+(injury?"✓":"—")+'</td><td class="'+(jail?"consequence-check":"consequence-none")+'" title="'+(jail?"Jailed":"No jail log")+'">'+(jail?"✓":"—")+'</td><td>'+money(x.cashReward)+'</td><td>'+esc((x.rewards||[]).map(r=>r.quantity+" × "+r.name+" ("+(r.marketValue===null||r.marketValue===undefined?"value pending":money(r.marketValue))+")").join(", ")||"—")+'</td><td>'+money(x.expenses)+'</td><td class="'+(net(x)>=0?"green":"red")+'">'+money(net(x))+'</td><td><button class="btn" data-delete-ind="'+esc(x.id)+'">Delete</button></td></tr>';
    }).join("");
    $("crimeEmpty").style.display=individual.length?"none":"block";
    $("ocRows").innerHTML=organized.slice().sort((a,b)=>Date.parse(b.date)-Date.parse(a.date)).map(x=>{const total=(x.allocations||[]).reduce((s,a)=>s+a.amount,0),paid=(x.allocations||[]).filter(a=>a.status==="paid").reduce((s,a)=>s+a.amount,0),allocationText=(x.allocations||[]).map((a,i)=>esc(a.member)+" "+money(a.amount)+" · "+a.status+' <button class="btn" data-toggle-oc="'+esc(x.id)+'" data-allocation-index="'+i+'">'+(a.status==="paid"?"Mark pending":"Mark paid")+'</button>').join("<br>");return '<tr><td>'+new Date(x.date).toLocaleString(undefined,{timeZone:"UTC"})+" UTC"+'</td><td>'+esc(x.crimeType)+'</td><td>'+esc(x.outcome)+'</td><td>'+esc((x.members||[]).join(", "))+'</td><td>'+money(x.factionCash)+'</td><td>'+money(x.losses)+'</td><td>'+money(paid)+' paid / '+money(total)+' allocated<br><small>'+allocationText+'</small></td><td><button class="btn" data-delete-oc="'+esc(x.id)+'">Delete</button></td></tr>';}).join("");
    $("ocEmpty").style.display=organized.length?"none":"block";
    const types=new Map();
    for(const x of countedIndividual){
      const t=types.get(x.crimeType)||{attempts:0,success:0,net:0,nerve:0,known:0,knownNet:0};
      t.attempts++;if(x.outcome==="success")t.success++;t.net+=net(x);
      const n=nerveSpent(x);if(n!==null){t.nerve+=n;t.known++;t.knownNet+=net(x);}
      types.set(x.crimeType,t);
    }
    const rows=[...types.entries()].map(([name,t])=>({name,...t,rate:t.nerve?t.knownNet/t.nerve:null}));
    rows.sort((a,b)=>a.rate===null?(b.rate===null?b.net-a.net:1):b.rate===null?-1:b.rate-a.rate);
    const totalNerve=rows.reduce((s,t)=>s+t.nerve,0),knownNet=rows.reduce((s,t)=>s+t.knownNet,0);
    const missing=rows.reduce((s,t)=>s+t.attempts-t.known,0);
    const maxRate=Math.max(1,...rows.map(t=>Math.abs(t.rate??0)));
    const rateMoney=n=>n===null?"—":money(n);
    const metric=(label,value)=>'<div class="card"><div class="metric-label">'+label+'</div><div class="metric">'+value+'</div></div>';
    $("crimeStats").innerHTML='<div class="grid" style="grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin-bottom:14px">'+
      metric("Total nerve spent",totalNerve.toLocaleString())+
      metric("Net profit / nerve",rateMoney(totalNerve?knownNet/totalNerve:null))+
      metric("Best measured crime",rows.find(t=>t.rate!==null)?esc(rows.find(t=>t.rate!==null).name):"—")+
      '</div><h3>Profit per nerve by crime</h3><p class="small">Ranked by net profit per nerve, including failed attempts. Item rewards use their recorded market values.</p>'+
      rows.filter(t=>t.rate!==null).map(t=>'<div style="margin:10px 0"><div class="row"><strong>'+esc(t.name)+'</strong><span>'+rateMoney(t.rate)+' / nerve</span></div><div style="height:9px;background:rgba(128,128,128,.18);border-radius:5px;overflow:hidden"><div style="height:100%;width:'+Math.max(1,Math.abs(t.rate)/maxRate*100)+'%;background:'+(t.rate>=0?'#16a34a':'#dc2626')+';border-radius:5px"></div></div></div>').join('')+
      '<h3>Crime breakdown</h3><div class="tablewrap"><table><thead><tr><th>Crime</th><th>Attempts</th><th>Success rate</th><th>Nerve / attempt</th><th>Total nerve</th><th>Net result</th><th>Profit / nerve</th></tr></thead><tbody>'+
      rows.map(t=>'<tr><td>'+esc(t.name)+'</td><td>'+t.attempts+'</td><td>'+(t.success/t.attempts*100).toFixed(1)+'%</td><td>'+(t.known?(t.nerve/t.known).toFixed(2):'—')+'</td><td>'+t.nerve.toLocaleString()+'</td><td>'+money(t.net)+'</td><td class="'+(t.rate===null?'':t.rate>=0?'green':'red')+'">'+rateMoney(t.rate)+'</td></tr>').join('')+
      '</tbody></table></div><p class="small">Nerve is taken from recorded Torn crime logs. '+(missing?missing+' attempt(s) lack a recorded nerve cost and are excluded from profit-per-nerve calculations. ':'')+'Organized Crimes are excluded. Unpriced item rewards are not included until valued.</p>';
  }
  function view(name){activeView=name;$("crimeIndividualPanel").hidden=name!=="individual";$("crimeOrganizedPanel").hidden=name!=="organized";$("crimeStatsPanel").hidden=name!=="stats";document.querySelectorAll("[data-crime-view]").forEach(b=>{b.classList.toggle("primary",b.dataset.crimeView===name);});}
  section.addEventListener("click",async e=>{
    const v=e.target.closest("[data-crime-view]");if(v){view(v.dataset.crimeView);return;}
    const del=e.target.closest("[data-delete-ind]");if(del){if(!confirm("Delete this individual crime record?"))return;individual=individual.filter(x=>x.id!==del.dataset.deleteInd);try{await persist();render();}catch(err){setStatus("Delete not saved: "+err.message);}return;}
    const od=e.target.closest("[data-delete-oc]");if(od){if(!confirm("Delete this Organized Crime record?"))return;organized=organized.filter(x=>x.id!==od.dataset.deleteOc);try{await persist();render();}catch(err){setStatus("Delete not saved: "+err.message);}return;}
    const toggle=e.target.closest("[data-toggle-oc]");if(toggle){const x=organized.find(r=>r.id===toggle.dataset.toggleOc),index=Number(toggle.dataset.allocationIndex);if(!x||!Number.isSafeInteger(index)||!x.allocations?.[index])return;const a=x.allocations[index];a.status=a.status==="paid"?"pending":"paid";try{await persist();render();}catch(err){a.status=a.status==="paid"?"pending":"paid";setStatus("Payout update not saved: "+err.message);}return;}
  });
  $("ocAdd").addEventListener("click",async()=>{
    const type=$("ocType").value.trim(),date=$("ocDate").value;
    if(!type||!date){setStatus("Enter an Organized Crime type and date.");return;}
    const allocations=$("ocAllocations").value.split(",").map(s=>s.trim()).filter(Boolean).map(s=>{const i=s.lastIndexOf(":");return {member:s.slice(0,i).trim(),amount:Number(s.slice(i+1).trim()),status:"pending"};});
    if(allocations.some(a=>!a.member||!Number.isFinite(a.amount)||a.amount<0)){setStatus("Use Member:Amount for each allocation.");return;}
    organized.push({id:crypto.randomUUID(),crimeType:type,date:new Date(date+"Z").toISOString(),outcome:$("ocOutcome").value,members:$("ocMembers").value.split(",").map(s=>s.trim()).filter(Boolean),factionCash:Number($("ocFactionCash").value)||0,losses:Number($("ocLosses").value)||0,factionItemRewards:$("ocItems").value,allocations,notes:$("ocNotes").value,createdAt:new Date().toISOString()});
    try{await persist();render();$("ocType").value="";$("ocMembers").value="";$("ocAllocations").value="";$("ocFactionCash").value="0";$("ocLosses").value="0";$("ocItems").value="";$("ocNotes").value="";}catch(e){organized.pop();setStatus("OC was not saved: "+e.message);}
  });
  $("crimeExport").addEventListener("click",()=>{
    const rows=[["Type","Date","Crime","Outcome","Injury / hospital","Jail","Cash reward","Item reward market value","Expenses","Net result","Members / notes","Nerve spent","Net profit per nerve"]];
    for(const x of individual)rows.push(["Individual",x.date,x.crimeType,x.outcome,(x.injuryHospital||x.hospitalized||["Injury","Injury / hospital","Hospital"].includes(x.criticalReason))?"Yes":"No",(x.jailed||x.criticalReason==="Jail")?"Yes":"No",x.cashReward,(x.rewards||[]).reduce((s,r)=>s+Number(r.marketValue||0),0),x.expenses,net(x),x.notes||"",nerveSpent(x)??"",nerveSpent(x)?net(x)/nerveSpent(x):""]);
    for(const x of organized)rows.push(["Organized",x.date,x.crimeType,x.outcome,x.factionCash,"",x.losses,"","Members: "+(x.members||[]).join("; ")+" | Allocations: "+(x.allocations||[]).map(a=>a.member+":"+a.amount+":"+a.status).join("; ")]);
    const csv=rows.map(row=>row.map(v=>'"'+String(v??"").replace(/"/g,'""')+'"').join(",")).join("\r\n"),blob=new Blob(["\ufeff"+csv],{type:"text/csv;charset=utf-8"}),url=URL.createObjectURL(blob),a=document.createElement("a");a.href=url;a.download="torn-crime-tracker.csv";a.click();URL.revokeObjectURL(url);
  });
  // The shared sectionNavigation change handler calls showTab() for this option.
  $("crimeSyncNow").addEventListener("click",()=>void syncCrimeLogs());
  load().then(()=>void syncCrimeLogs());
  setInterval(()=>{if(!document.hidden)void syncCrimeLogs();},30000);
  document.addEventListener("visibilitychange",()=>{if(!document.hidden)void syncCrimeLogs();});
  view("individual");
})();