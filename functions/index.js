"use strict";

const {setGlobalOptions}=require("firebase-functions/v2");
const {onRequest}=require("firebase-functions/v2/https");
const {defineSecret}=require("firebase-functions/params");
const {getAuth}=require("firebase-admin/auth");
const {getFirestore,FieldValue,Timestamp}=require("firebase-admin/firestore");
const {initializeApp}=require("firebase-admin/app");
const {
  MODEL_CATALOG,PLANS,normalizePlan,canUseModel,buildWindows,usageNumbers,checkQuota,
  estimateInputTokens,validateMessages,compactMessages,calculateWeightedTokens
}=require("./src/policy");

initializeApp();
setGlobalOptions({region:"us-central1",maxInstances:10});

const OPENROUTER_API_KEY=defineSecret("OPENROUTER_API_KEY");
const db=getFirestore();
const FCFA_PER_USD=613.51;
const OPENROUTER_FEE=1.055;
const RESERVATION_MARGIN=1.25;
const MODEL_CACHE_MS=60*1000;
const DEFAULT_ORIGINS=["https://corpsai.web.app","https://corpsai.firebaseapp.com","http://localhost:5000","http://127.0.0.1:5000"];
let modelCache=null,modelCacheTime=0;

function allowedOrigins(){
  const configured=(process.env.CORPSAI_ALLOWED_ORIGINS||"").split(",").map(value=>value.trim()).filter(Boolean);
  return new Set([...DEFAULT_ORIGINS,...configured]);
}

function setCors(req,res){
  const origin=req.get("origin");
  const allowed=!origin||allowedOrigins().has(origin)||/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(origin);
  if(origin&&allowed){
    res.set("Access-Control-Allow-Origin",origin);
    res.set("Vary","Origin");
  }
  res.set("Access-Control-Allow-Methods","GET, POST, OPTIONS");
  res.set("Access-Control-Allow-Headers","Authorization, Content-Type");
  res.set("Access-Control-Max-Age","3600");
  return allowed;
}

function sendError(res,status,code,message){
  res.status(status).json({error:{code,message}});
}

async function authenticatedUser(req){
  const match=String(req.get("authorization")||"").match(/^Bearer\s+(.+)$/i);
  if(!match)throw Object.assign(new Error("Connecte-toi pour utiliser le service IA."),{status:401,code:"unauthenticated"});
  try{
    const token=await getAuth().verifyIdToken(match[1]);
    if(token.firebase?.sign_in_provider==="anonymous")throw new Error("Anonymous sign-in is not allowed.");
    return token;
  }catch(error){
    if(error.status)throw error;
    throw Object.assign(new Error("Session Firebase invalide ou expirée. Reconnecte-toi."),{status:401,code:"unauthenticated"});
  }
}

function currentPlan(entitlement,now=Date.now()){
  const expiresAt=entitlement?.expiresAt;
  const expiry=expiresAt&&typeof expiresAt.toMillis==="function"?expiresAt.toMillis():Number(expiresAt)||0;
  if(expiry&&expiry<=now)return"free";
  return normalizePlan(entitlement?.plan);
}

async function openRouterModels(apiKey){
  if(modelCache&&Date.now()-modelCacheTime<MODEL_CACHE_MS)return modelCache;
  const response=await fetch("https://openrouter.ai/api/v1/models",{
    headers:{Authorization:"Bearer "+apiKey},
    signal:AbortSignal.timeout(12000)
  });
  if(!response.ok)throw Object.assign(new Error("Impossible de vérifier les tarifs OpenRouter."),{status:503,code:"pricing_unavailable"});
  const payload=await response.json();
  const records=new Map((Array.isArray(payload.data)?payload.data:[]).map(model=>[model.id,model]));
  const next=new Map();
  for(const entry of MODEL_CATALOG){
    const record=records.get(entry.id),pricing=record?.pricing;
    const prompt=Number(pricing?.prompt),completion=Number(pricing?.completion);
    if(Number.isFinite(prompt)&&prompt>=0&&Number.isFinite(completion)&&completion>=0){
      next.set(entry.id,{prompt,completion,maxCompletionTokens:Number(record.top_provider?.max_completion_tokens)||0});
    }
  }
  modelCache=next;modelCacheTime=Date.now();
  return next;
}

function estimateCostFcfa(inputTokens,outputTokens,pricing,withMargin=false){
  const usd=inputTokens*pricing.prompt+outputTokens*pricing.completion;
  const total=usd*OPENROUTER_FEE*FCFA_PER_USD*(withMargin?RESERVATION_MARGIN:1);
  return Math.ceil(total);
}

function affordableOutput(inputTokens,maxOutputTokens,availableFcfa,pricing){
  let low=0,high=maxOutputTokens;
  while(low<high){
    const mid=Math.ceil((low+high)/2);
    if(estimateCostFcfa(inputTokens,mid,pricing,true)<=availableFcfa)low=mid;
    else high=mid-1;
  }
  return low;
}

function validateTools(tools){
  if(tools===undefined)return undefined;
  if(!Array.isArray(tools)||tools.length>12)throw Object.assign(new Error("Liste d’outils invalide."),{status:400,code:"invalid_tools"});
  for(const tool of tools){
    if(tool?.type!=="function"||!/^[_a-zA-Z][_a-zA-Z0-9]{0,63}$/.test(tool.function?.name||"")||!tool.function.parameters){
      throw Object.assign(new Error("Définition d’outil invalide."),{status:400,code:"invalid_tools"});
    }
  }
  return tools;
}

function getWindowSnapshots(windows,snapshots){
  return windows.map((window,index)=>({...window,data:snapshots[index].exists?snapshots[index].data():{}}));
}

function remainingWeighted(plan,windows,weight,inputTokens,modelMaxOutput){
  const limits=PLANS[plan].limits;
  let output=Math.min(PLANS[plan].maxOutputTokens,modelMaxOutput);
  for(const window of windows){
    const usage=usageNumbers(window.data);
    const remaining=limits[window.period]-usage.usedWeightedTokens-usage.reservedWeightedTokens;
    output=Math.min(output,Math.floor(remaining/weight)-inputTokens);
  }
  return Math.max(0,output);
}

function walletBalances(wallet,now){
  const expiresAt=wallet?.expiresAt&&typeof wallet.expiresAt.toMillis==="function"?wallet.expiresAt.toMillis():Number(wallet?.expiresAt)||0;
  if(!wallet||!expiresAt||expiresAt<=now)return{tokens:0,reservedTokens:0,budget:0,reservedBudget:0};
  return{
    tokens:Math.max(0,Number(wallet.weightedTokensRemaining)||0),
    reservedTokens:Math.max(0,Number(wallet.reservedWeightedTokens)||0),
    budget:Math.max(0,Number(wallet.apiBudgetFcfaRemaining)||0),
    reservedBudget:Math.max(0,Number(wallet.reservedCostFcfa)||0)
  };
}

async function expireReservations(uid){
  const activeCollection=db.collection(`users/${uid}/activeRequests`);
  const expiresBefore=Timestamp.fromMillis(Date.now());
  for(let batch=0;batch<5;batch++){
    const count=await db.runTransaction(async transaction=>{
      const query=activeCollection.where("expiresAt","<=",expiresBefore).limit(20);
      const expired=await transaction.get(query);
      if(expired.empty)return 0;
      const items=expired.docs.map(document=>({ref:document.ref,data:document.data()}));
      const refs=new Map();
      const addRef=ref=>refs.set(ref.path,ref);
      for(const item of items){
        addRef(db.doc(`users/${uid}/usageLogs/${item.data.requestId}`));
        if(item.data.mode==="wallet")addRef(db.doc(`users/${uid}/billing/wallet`));
        for(const window of item.data.windows||[])addRef(db.doc(`users/${uid}/usageWindows/${window.id}`));
      }
      const snapshots=await Promise.all([...refs.values()].map(ref=>transaction.get(ref)));
      const byPath=new Map([...refs.values()].map((ref,index)=>[ref.path,snapshots[index]]));
      const releaseByWindow=new Map();
      let releaseWalletTokens=0,releaseWalletCost=0;
      for(const item of items){
        const request=item.data,logRef=db.doc(`users/${uid}/usageLogs/${request.requestId}`);
        const log=byPath.get(logRef.path)?.data();
        if(log?.status==="reserved"){
          if(request.mode==="wallet"){
            releaseWalletTokens+=Number(request.weightedTokensReserved)||0;
            releaseWalletCost+=Number(request.costFcfaReserved)||0;
          }else{
            for(const window of request.windows||[]){
              const previous=releaseByWindow.get(window.id)||{tokens:0,cost:0};
              previous.tokens+=Number(request.weightedTokensReserved)||0;
              if(window.period==="month")previous.cost+=Number(request.costFcfaReserved)||0;
              releaseByWindow.set(window.id,previous);
            }
          }
          transaction.update(logRef,{status:"expired",expiredAt:FieldValue.serverTimestamp(),actualWeightedTokens:0,actualCostFcfa:0});
        }
        transaction.delete(item.ref);
      }
      for(const[id,release]of releaseByWindow){
        const ref=db.doc(`users/${uid}/usageWindows/${id}`),snapshot=byPath.get(ref.path),values=usageNumbers(snapshot?.exists?snapshot.data():{});
        transaction.set(ref,{
          reservedWeightedTokens:Math.max(0,values.reservedWeightedTokens-release.tokens),
          reservedCostFcfa:Math.max(0,values.reservedCostFcfa-release.cost),
          updatedAt:FieldValue.serverTimestamp()
        },{merge:true});
      }
      if(releaseWalletTokens||releaseWalletCost){
        const ref=db.doc(`users/${uid}/billing/wallet`),snapshot=byPath.get(ref.path),balance=walletBalances(snapshot?.exists?snapshot.data():{},Date.now());
        transaction.set(ref,{
          reservedWeightedTokens:Math.max(0,balance.reservedTokens-releaseWalletTokens),
          reservedCostFcfa:Math.max(0,balance.reservedBudget-releaseWalletCost),
          updatedAt:FieldValue.serverTimestamp()
        },{merge:true});
      }
      return items.length;
    });
    if(count<20)return;
  }
}

async function reserveRequest({uid,requestId,modelEntry,messages,tools,pricing,modelMaxOutput}){
  await expireReservations(uid);
  const now=Date.now(),windows=buildWindows(now),windowRefs=windows.map(window=>db.doc(`users/${uid}/usageWindows/${window.id}`));
  const entitlementRef=db.doc(`users/${uid}/entitlements/current`);
  const walletRef=db.doc(`users/${uid}/billing/wallet`);
  const rateRef=db.doc(`users/${uid}/rateLimits/aiGateway`);
  const logRef=db.doc(`users/${uid}/usageLogs/${requestId}`);
  const activeRef=db.doc(`users/${uid}/activeRequests/${requestId}`);
  const inputTokens=estimateInputTokens(messages,tools);
  if(inputTokens>PLANS.ultra.maxInputTokens){
    throw Object.assign(new Error("Le contexte dépasse la limite maximale du plan Ultra."),{status:413,code:"context_too_large"});
  }
  return db.runTransaction(async transaction=>{
    const refs=[entitlementRef,...windowRefs,walletRef,rateRef,logRef];
    const snapshots=await Promise.all(refs.map(ref=>transaction.get(ref)));
    const entitlement=snapshots[0].exists?snapshots[0].data():{};
    const plan=currentPlan(entitlement,now);
    if(inputTokens>PLANS[plan].maxInputTokens){
      throw Object.assign(new Error(`Le contexte dépasse la limite du plan ${PLANS[plan].name}.`),{status:413,code:"context_too_large"});
    }
    if(!canUseModel(modelEntry.id,plan)){
      throw Object.assign(new Error(`Ce modèle est réservé au plan ${PLANS[modelEntry.minPlan].name} ou supérieur.`),{status:403,code:"model_locked"});
    }
    if(plan==="free"&&!modelEntry.id.endsWith(":free")){
      throw Object.assign(new Error("Le plan Free est limité aux modèles OpenRouter gratuits."),{status:403,code:"free_model_only"});
    }
    if(snapshots[snapshots.length-1].exists){
      throw Object.assign(new Error("Cette requête a déjà été traitée."),{status:409,code:"duplicate_request"});
    }
    const rateSnapshot=snapshots[snapshots.length-2],rate=rateSnapshot.exists?rateSnapshot.data():{};
    const minuteStart=Math.floor(now/60000)*60000;
    const count=Number(rate.minuteStartMs)===minuteStart?Number(rate.count)||0:0;
    if(count>=20)throw Object.assign(new Error("Trop de requêtes. Réessaie dans une minute."),{status:429,code:"rate_limited"});
    const windowData=getWindowSnapshots(windows,snapshots.slice(1,1+windows.length));
    const weight=modelEntry.weight;
    const inputWeighted=inputTokens*weight;
    const month=windowData.find(window=>window.period==="month");
    const monthUsage=usageNumbers(month.data);
    const apiAvailable=Math.max(0,PLANS[plan].apiBudgetFcfa-monthUsage.usedCostFcfa-monthUsage.reservedCostFcfa);
    let outputTokens=remainingWeighted(plan,windowData,weight,inputTokens,modelMaxOutput);
    outputTokens=affordableOutput(inputTokens,outputTokens,apiAvailable,pricing);
    let mode="quota",weightedTokens=0,costFcfa=0;
    if(outputTokens>0){
      weightedTokens=calculateWeightedTokens(inputTokens,outputTokens,0,weight);
      costFcfa=estimateCostFcfa(inputTokens,outputTokens,pricing,true);
      const check=checkQuota(plan,windowData,weightedTokens,costFcfa);
      if(!check.allowed)outputTokens=0;
    }
    if(!outputTokens){
      const walletSnapshot=snapshots[1+windows.length],wallet=walletSnapshot.exists?walletSnapshot.data():{};
      const balance=walletBalances(wallet,now);
      const tokenCapacity=Math.floor((balance.tokens-balance.reservedTokens)/weight)-inputTokens;
      const budgetCapacity=balance.budget-balance.reservedBudget;
      outputTokens=affordableOutput(inputTokens,Math.min(PLANS[plan].maxOutputTokens,modelMaxOutput,tokenCapacity),budgetCapacity,pricing);
      if(outputTokens<=0){
        throw Object.assign(new Error("Quota ou budget API épuisé. Recharge ton forfait ou attends le renouvellement des limites."),{status:429,code:"quota_exceeded"});
      }
      mode="wallet";
      weightedTokens=calculateWeightedTokens(inputTokens,outputTokens,0,weight);
      costFcfa=estimateCostFcfa(inputTokens,outputTokens,pricing,true);
    }
    for(let index=0;index<windowRefs.length;index++){
      const window=windowData[index],usage=usageNumbers(window.data);
      transaction.set(windowRefs[index],{
        period:window.period,startAt:Timestamp.fromMillis(window.startMs),endAt:Timestamp.fromMillis(window.endMs),
        usedWeightedTokens:usage.usedWeightedTokens,reservedWeightedTokens:usage.reservedWeightedTokens+(mode==="quota"?weightedTokens:0),
        usedCostFcfa:usage.usedCostFcfa,reservedCostFcfa:usage.reservedCostFcfa+(mode==="quota"&&window.period==="month"?costFcfa:0),
        deleteAt:Timestamp.fromMillis(window.endMs+(window.period==="month"?400:90)*86400000),
        updatedAt:FieldValue.serverTimestamp()
      },{merge:true});
    }
    if(mode==="wallet"){
      const walletSnapshot=snapshots[1+windows.length],wallet=walletSnapshot.exists?walletSnapshot.data():{},balance=walletBalances(wallet,now);
      transaction.set(walletRef,{
        reservedWeightedTokens:balance.reservedTokens+weightedTokens,
        reservedCostFcfa:balance.reservedBudget+costFcfa,
        updatedAt:FieldValue.serverTimestamp()
      },{merge:true});
    }
    transaction.set(rateRef,{minuteStartMs:minuteStart,count:count+1,updatedAt:FieldValue.serverTimestamp()},{merge:true});
    transaction.create(logRef,{
      requestId,modelId:modelEntry.id,plan,weight,mode,status:"reserved",
      inputTokensEstimated:inputTokens,outputTokensReserved:outputTokens,
      weightedTokensReserved:weightedTokens,costFcfaReserved:costFcfa,
      windows:windows.map(window=>({id:window.id,period:window.period})),
      reservationExpiresAt:Timestamp.fromMillis(now+12*60000),deleteAt:Timestamp.fromMillis(now+90*86400000),
      createdAt:FieldValue.serverTimestamp()
    });
    transaction.create(activeRef,{
      requestId,mode,weightedTokensReserved:weightedTokens,costFcfaReserved:costFcfa,
      windows:windows.map(window=>({id:window.id,period:window.period})),
      expiresAt:Timestamp.fromMillis(now+12*60000),createdAt:FieldValue.serverTimestamp()
    });
    return{plan,mode,inputTokens,outputTokens,weightedTokens,costFcfa,windows,logRef,windowRefs,walletRef,activeRef};
  });
}

async function settleRequest(reservation,usage,outputBytes,status){
  const providerRejected=status==="provider_error"&&!usage;
  const actualInput=providerRejected?0:Math.max(0,Math.floor(Number(usage?.prompt_tokens)||reservation.inputTokens));
  const actualOutput=providerRejected?0:Math.max(0,Math.floor(Number(usage?.completion_tokens)||Math.ceil(outputBytes/2)));
  const reasoning=Math.max(0,Math.floor(Number(usage?.reasoning_tokens)||0));
  const billableOutput=Math.max(actualOutput,reasoning);
  const actualWeighted=calculateWeightedTokens(actualInput,billableOutput,0,reservation.weight);
  const pricing=reservation.pricing;
  const estimatedUsd=actualInput*pricing.prompt+billableOutput*pricing.completion;
  const reportedUsd=Number(usage?.cost);
  const usd=Number.isFinite(reportedUsd)&&reportedUsd>=0?Math.max(reportedUsd,estimatedUsd):estimatedUsd;
  const actualCost=Math.ceil(usd*OPENROUTER_FEE*FCFA_PER_USD);
  const refs=[reservation.logRef,...reservation.windowRefs,reservation.walletRef,reservation.activeRef];
  await db.runTransaction(async transaction=>{
    const snapshots=await Promise.all(refs.map(ref=>transaction.get(ref)));
    const log=snapshots[0].exists?snapshots[0].data():null;
    if(!log||log.status!=="reserved")return;
    if(reservation.mode==="quota"){
      for(let index=0;index<reservation.windowRefs.length;index++){
        const snapshot=snapshots[index+1],data=snapshot.exists?snapshot.data():{},window=reservation.windows[index];
        const values=usageNumbers(data);
        transaction.set(reservation.windowRefs[index],{
          reservedWeightedTokens:Math.max(0,values.reservedWeightedTokens-reservation.weightedTokens),
          usedWeightedTokens:values.usedWeightedTokens+actualWeighted,
          reservedCostFcfa:Math.max(0,values.reservedCostFcfa-(window.period==="month"?reservation.costFcfa:0)),
          usedCostFcfa:values.usedCostFcfa+(window.period==="month"?actualCost:0),
          updatedAt:FieldValue.serverTimestamp()
        },{merge:true});
      }
    }else{
      const walletSnapshot=snapshots[1+reservation.windowRefs.length],wallet=walletSnapshot.exists?walletSnapshot.data():{},balance=walletBalances(wallet,Date.now());
      transaction.set(reservation.walletRef,{
        weightedTokensRemaining:Math.max(0,balance.tokens-actualWeighted),
        reservedWeightedTokens:Math.max(0,balance.reservedTokens-reservation.weightedTokens),
        apiBudgetFcfaRemaining:Math.max(0,balance.budget-actualCost),
        reservedCostFcfa:Math.max(0,balance.reservedBudget-reservation.costFcfa),
        updatedAt:FieldValue.serverTimestamp()
      },{merge:true});
    }
    transaction.update(reservation.logRef,{
      status,actualInputTokens:actualInput,actualOutputTokens:actualOutput,actualReasoningTokens:reasoning,
      actualWeightedTokens:actualWeighted,actualCostFcfa:actualCost,finishedAt:FieldValue.serverTimestamp()
    });
    transaction.delete(reservation.activeRef);
  });
}

function snapshotUsage(windows,snapshots,plan){
  const values=getWindowSnapshots(windows,snapshots);
  return values.map(window=>{
    const usage=usageNumbers(window.data);
    return{period:window.period,startMs:window.startMs,endMs:window.endMs,limit:PLANS[plan].limits[window.period],...usage};
  });
}

async function accountCatalog(uid){
  await expireReservations(uid);
  const now=Date.now(),windows=buildWindows(now);
  const entitlementRef=db.doc(`users/${uid}/entitlements/current`);
  const windowRefs=windows.map(window=>db.doc(`users/${uid}/usageWindows/${window.id}`));
  const walletRef=db.doc(`users/${uid}/billing/wallet`);
  const snapshots=await Promise.all([entitlementRef,...windowRefs,walletRef].map(ref=>ref.get()));
  const entitlement=snapshots[0].exists?snapshots[0].data():{};
  const plan=currentPlan(entitlement,now),usage=snapshotUsage(windows,snapshots.slice(1,1+windows.length),plan);
  const wallet=walletBalances(snapshots.at(-1).exists?snapshots.at(-1).data():{},now);
  return{
    plan,planName:PLANS[plan].name,priceFcfa:PLANS[plan].priceFcfa,apiBudgetFcfa:PLANS[plan].apiBudgetFcfa,
    limits:PLANS[plan].limits,maxOutputTokens:PLANS[plan].maxOutputTokens,usage,
    wallet:{weightedTokensAvailable:Math.max(0,wallet.tokens-wallet.reservedTokens),apiBudgetFcfaAvailable:Math.max(0,wallet.budget-wallet.reservedBudget)},
    models:MODEL_CATALOG.map(model=>({...model,available:canUseModel(model.id,plan)}))
  };
}

function parseSseLine(line,onUsage,onOutput){
  if(!line.startsWith("data:"))return;
  const data=line.slice(5).trim();
  if(!data||data==="[DONE]")return;
  try{
    const payload=JSON.parse(data);
    if(payload.usage)onUsage(payload.usage);
    const delta=payload.choices?.[0]?.delta;
    if(typeof delta?.content==="string")onOutput(Buffer.byteLength(delta.content,"utf8"));
    const reasoning=delta?.reasoning_content||delta?.reasoning;
    if(typeof reasoning==="string")onOutput(Buffer.byteLength(reasoning,"utf8"));
    if(Array.isArray(delta?.tool_calls))onOutput(Buffer.byteLength(JSON.stringify(delta.tool_calls),"utf8"));
  }catch(error){}
}

async function streamCompletion(req,res,uid,modelEntry,body,apiKey){
  const pricingMap=await openRouterModels(apiKey),pricing=pricingMap.get(modelEntry.id);
  if(!pricing)throw Object.assign(new Error("Tarif OpenRouter indisponible pour ce modèle. Réessaie plus tard."),{status:503,code:"pricing_unavailable"});
  const entitlement=await db.doc(`users/${uid}/entitlements/current`).get();
  const requestedPlan=currentPlan(entitlement.exists?entitlement.data():{});
  const tools=validateTools(body.tools);
  const toolTokens=estimateInputTokens([],tools);
  const messageLimit=Math.max(1,PLANS[requestedPlan].maxInputTokens-toolTokens);
  const messages=compactMessages(validateMessages(body.messages),messageLimit);
  if(estimateInputTokens(messages,tools)>PLANS[requestedPlan].maxInputTokens){
    throw Object.assign(new Error(`Le contexte dépasse la limite du plan ${PLANS[requestedPlan].name}.`),{status:413,code:"context_too_large"});
  }
  const requestId=require("node:crypto").randomUUID();
  const reservation=await reserveRequest({
    uid,requestId,modelEntry,messages,tools,pricing,modelMaxOutput:pricing.maxCompletionTokens||PLANS.ultra.maxOutputTokens
  });
  Object.assign(reservation,{pricing,weight:modelEntry.weight,windows:reservation.windows});
  const controller=new AbortController();
  const timeout=setTimeout(()=>controller.abort(),510000);
  let usage=null,outputBytes=0,settled=false,downstreamClosed=false;
  const settle=async(status)=>{
    if(settled)return;
    await settleRequest(reservation,usage,outputBytes,status);
    settled=true;
  };
  res.on("close",()=>{
    if(!res.writableEnded){
      downstreamClosed=true;controller.abort();
      settle("cancelled").catch(error=>console.error("AI request settlement failed",requestId,error));
    }
  });
  try{
    const headers={
      Authorization:"Bearer "+apiKey,"Content-Type":"application/json",
      "HTTP-Referer":"https://corpsai.web.app","X-Title":"Corps IA"
    };
    const upstreamBody={
      model:modelEntry.id,messages,stream:true,stream_options:{include_usage:true},
      max_tokens:reservation.outputTokens
    };
    if(tools?.length){upstreamBody.tools=tools;upstreamBody.tool_choice="auto";}
    if(Number.isFinite(body.temperature))upstreamBody.temperature=Math.min(2,Math.max(0,body.temperature));
    if(Number.isFinite(body.top_p))upstreamBody.top_p=Math.min(1,Math.max(0,body.top_p));
    const upstream=await fetch("https://openrouter.ai/api/v1/chat/completions",{
      method:"POST",headers,body:JSON.stringify(upstreamBody),signal:controller.signal
    });
    if(!upstream.ok){
      await upstream.text();
      await settle("provider_error");
      console.error("OpenRouter request failed",{requestId,status:upstream.status});
      throw Object.assign(new Error(upstream.status===429?"OpenRouter limite temporairement les requêtes. Réessaie plus tard.":"Le fournisseur IA a refusé la requête."),{
        status:upstream.status===429?429:502,code:"provider_error"
      });
    }
    if(!upstream.body)throw Object.assign(new Error("Le fournisseur n’a pas retourné de flux."),{status:502,code:"provider_stream_missing"});
    res.status(200);
    res.set("Content-Type","text/event-stream; charset=utf-8");
    res.set("Cache-Control","no-cache, no-transform");
    res.set("Connection","keep-alive");
    res.set("X-Accel-Buffering","no");
    const reader=upstream.body.getReader(),decoder=new TextDecoder();
    let lineBuffer="";
    for(;;){
      const{done,value}=await reader.read();
      if(value){
        const text=decoder.decode(value,{stream:!done});
        lineBuffer+=text;
        const lines=lineBuffer.split(/\r?\n/);lineBuffer=lines.pop()||"";
        lines.forEach(line=>parseSseLine(line,next=>{usage=next;},size=>{outputBytes+=size;}));
        if(!downstreamClosed)res.write(value);
      }
      if(done){
        if(lineBuffer)parseSseLine(lineBuffer,next=>{usage=next;},size=>{outputBytes+=size;});
        break;
      }
    }
    await settle("completed");
    if(!downstreamClosed)res.end();
  }catch(error){
    if(!settled)await settle(error.name==="AbortError"?"cancelled":"failed");
    if(error.name==="AbortError"||downstreamClosed)return;
    if(res.headersSent){
      if(!res.writableEnded)res.write(`data: ${JSON.stringify({error:{code:error.code||"gateway_error",message:error.message||"Erreur du service IA."}})}\n\ndata: [DONE]\n\n`);
      if(!res.writableEnded)res.end();
      return;
    }
    throw error;
  }finally{
    clearTimeout(timeout);
  }
}

exports.aiGateway=onRequest({
  timeoutSeconds:540,memory:"1GiB",secrets:[OPENROUTER_API_KEY],cors:false
},async(req,res)=>{
  const originAllowed=setCors(req);
  if(req.method==="OPTIONS"){res.status(originAllowed?204:403).end();return;}
  if(!originAllowed){sendError(res,403,"origin_not_allowed","Origine non autorisée.");return;}
  try{
    const identity=await authenticatedUser(req);
    if(req.method==="GET"&&req.path.replace(/\/+$/,"")==="/catalog"){
      res.json(await accountCatalog(identity.uid));return;
    }
    if(req.method==="POST"&&req.path.replace(/\/+$/,"")==="/chat/completions"){
      if(!req.body||typeof req.body!=="object"||Buffer.byteLength(JSON.stringify(req.body),"utf8")>1000000){
        sendError(res,413,"request_too_large","La requête dépasse la taille autorisée.");return;
      }
      const modelEntry=MODEL_CATALOG.find(entry=>entry.id===req.body.model);
      if(!modelEntry){sendError(res,400,"model_not_allowed","Ce modèle ne fait pas partie du catalogue autorisé.");return;}
      const apiKey=OPENROUTER_API_KEY.value();
      if(!apiKey){sendError(res,503,"gateway_not_configured","Le service IA sécurisé n’est pas encore configuré.");return;}
      await streamCompletion(req,res,identity.uid,modelEntry,req.body,apiKey);return;
    }
    sendError(res,404,"not_found","Route introuvable.");
  }catch(error){
    const status=Number(error.status)||500,code=error.code||"internal_error";
    if(status>=500)console.error("AI gateway request failed",{code,message:error.message});
    if(res.headersSent){
      if(!res.writableEnded)res.end();
      return;
    }
    sendError(res,status,code,status>=500?"Service IA temporairement indisponible.":error.message);
  }
});
