const MODEL_CATALOG=require("../../model-catalog");

const PLAN_ORDER=["free","standard","pro","ultra"];
const PLANS={
  free:{name:"Free",priceFcfa:0,apiBudgetFcfa:0,maxOutputTokens:2048,maxInputTokens:12000,limits:{twoHours:10000,day:25000,week:80000,month:240000}},
  standard:{name:"Standard",priceFcfa:3000,apiBudgetFcfa:900,maxOutputTokens:4096,maxInputTokens:24000,limits:{twoHours:45000,day:65000,week:220000,month:650000}},
  pro:{name:"Pro",priceFcfa:15000,apiBudgetFcfa:4500,maxOutputTokens:8192,maxInputTokens:48000,limits:{twoHours:130000,day:180000,week:650000,month:2100000}},
  ultra:{name:"Ultra",priceFcfa:35000,apiBudgetFcfa:10500,maxOutputTokens:16384,maxInputTokens:96000,limits:{twoHours:250000,day:320000,week:1200000,month:4800000}}
};

function normalizePlan(plan){
  return PLAN_ORDER.includes(plan)?plan:"free";
}

function canUseModel(modelId,plan){
  const activePlan=normalizePlan(plan),entry=MODEL_CATALOG.find(model=>model.id===modelId);
  if(!entry)return false;
  if(activePlan==="free")return modelId.endsWith(":free");
  return PLAN_ORDER.indexOf(activePlan)>=PLAN_ORDER.indexOf(entry.minPlan);
}

function buildWindows(now=Date.now()){
  const date=new Date(now),dayStart=Date.UTC(date.getUTCFullYear(),date.getUTCMonth(),date.getUTCDate());
  const weekStart=dayStart-((date.getUTCDay()+6)%7)*86400000;
  const monthStart=Date.UTC(date.getUTCFullYear(),date.getUTCMonth(),1);
  const twoHourStart=Math.floor(now/7200000)*7200000;
  return[
    {period:"twoHours",id:"twoHours-"+twoHourStart,startMs:twoHourStart,endMs:twoHourStart+7200000},
    {period:"day",id:"day-"+dayStart,startMs:dayStart,endMs:dayStart+86400000},
    {period:"week",id:"week-"+weekStart,startMs:weekStart,endMs:weekStart+7*86400000},
    {period:"month",id:"month-"+monthStart,startMs:monthStart,endMs:Date.UTC(date.getUTCFullYear(),date.getUTCMonth()+1,1)}
  ];
}

function usageNumbers(data={}){
  return{
    usedWeightedTokens:Math.max(0,Number(data.usedWeightedTokens)||0),
    reservedWeightedTokens:Math.max(0,Number(data.reservedWeightedTokens)||0),
    usedCostFcfa:Math.max(0,Number(data.usedCostFcfa)||0),
    reservedCostFcfa:Math.max(0,Number(data.reservedCostFcfa)||0)
  };
}

function checkQuota(plan,windows,weightedTokens,costFcfa){
  const activePlan=PLANS[normalizePlan(plan)];
  for(const window of windows){
    const usage=usageNumbers(window.data);
    if(usage.usedWeightedTokens+usage.reservedWeightedTokens+weightedTokens>activePlan.limits[window.period]){
      return{allowed:false,reason:"quota",period:window.period,plan:normalizePlan(plan)};
    }
    if(window.period==="month"&&usage.usedCostFcfa+usage.reservedCostFcfa+costFcfa>activePlan.apiBudgetFcfa){
      return{allowed:false,reason:"budget",period:"month",plan:normalizePlan(plan)};
    }
  }
  return{allowed:true,plan:normalizePlan(plan)};
}

function estimateInputTokens(messages,supplemental=null){
  const bytes=Buffer.byteLength(JSON.stringify(messages),"utf8")+Buffer.byteLength(JSON.stringify(supplemental),"utf8");
  return Math.max(1,Math.ceil(bytes/2));
}

function validateMessages(input){
  if(!Array.isArray(input)||!input.length||input.length>500){
    throw Object.assign(new Error("Le fil de discussion est invalide ou trop long."),{status:400,code:"invalid_messages"});
  }
  const allowedRoles=new Set(["system","user","assistant","tool"]);
  const messages=input.map(message=>{
    if(!message||!allowedRoles.has(message.role))throw Object.assign(new Error("Rôle de message invalide."),{status:400,code:"invalid_messages"});
    let content=message.content;
    if(Array.isArray(content)){
      const text=[];
      for(const part of content){
        if(part?.type==="image_url"||part?.type==="input_image"||part?.image_url){
          throw Object.assign(new Error("Les images ne sont pas prises en charge par les modèles de ce service."),{status:400,code:"images_not_supported"});
        }
        if(part?.type==="text"&&typeof part.text==="string")text.push(part.text);
      }
      content=text.join("\n");
    }
    if(content!==null&&typeof content!=="string")throw Object.assign(new Error("Contenu de message invalide."),{status:400,code:"invalid_messages"});
    if(typeof content==="string"&&(content.length>200000||/data:image\//i.test(content))){
      throw Object.assign(new Error("Le message dépasse la taille autorisée ou contient une image."),{status:400,code:"invalid_messages"});
    }
    const result={role:message.role,content};
    for(const key of ["name","tool_call_id","tool_calls"]){
      if(message[key]!==undefined)result[key]=message[key];
    }
    return result;
  });
  if(Buffer.byteLength(JSON.stringify(messages),"utf8")>900000){
    throw Object.assign(new Error("Le contexte dépasse la taille autorisée."),{status:413,code:"context_too_large"});
  }
  return messages;
}

function extractiveSummary(messages,maxChars=2400){
  const old=messages.map(message=>{
    const text=typeof message.content==="string"?message.content:(message.content||[]).filter(part=>part.type==="text").map(part=>part.text).join(" ");
    const role=message.role==="assistant"?"Assistant":"Utilisateur";
    return role+": "+String(text||"").replace(/\s+/g," ").trim().slice(0,220);
  }).filter(line=>line.length>12);
  let summary=old.slice(-16).join("\n");
  if(summary.length>maxChars)summary="…"+summary.slice(-(maxChars-1));
  return summary;
}

function compactMessages(messages,maxInputTokens){
  if(estimateInputTokens(messages)<=maxInputTokens)return messages;
  const system=messages[0]?.role==="system"?messages[0]:null;
  const history=system?messages.slice(1):messages.slice();
  const kept=history.slice(-8);
  while(kept[0]?.role==="tool")kept.shift();
  const removed=history.slice(0,-8);
  const summary=extractiveSummary(removed);
  const compacted=[...(system?[system]:[]),...(summary?[{role:"user",content:"Résumé automatique des échanges précédents (extrait de messages) :\n"+summary}]:[]),...kept];
  while(compacted.length>(system?1:0)&&estimateInputTokens(compacted)>maxInputTokens){
    const removable=system?2:1;
    if(compacted.length>removable)compacted.splice(removable,1);
    else break;
  }
  if(estimateInputTokens(compacted)>maxInputTokens){
    const last=compacted[compacted.length-1];
    if(last&&typeof last.content==="string"){
      const prefix=compacted.slice(0,-1),emptyLast={...last,content:""};
      const remaining=Math.max(0,maxInputTokens-estimateInputTokens([...prefix,emptyLast]));
      last.content=last.content.slice(-remaining*2);
    }
  }
  return compacted;
}

function calculateWeightedTokens(inputTokens,outputTokens,reasoningTokens,weight){
  const counts=[inputTokens,outputTokens,reasoningTokens].map(value=>Math.max(0,Math.floor(Number(value)||0)));
  const multiplier=Math.max(1,Math.floor(Number(weight)||1));
  return counts.reduce((total,value)=>total+value,0)*multiplier;
}

module.exports={MODEL_CATALOG,PLAN_ORDER,PLANS,normalizePlan,canUseModel,buildWindows,usageNumbers,checkQuota,estimateInputTokens,validateMessages,extractiveSummary,compactMessages,calculateWeightedTokens};
