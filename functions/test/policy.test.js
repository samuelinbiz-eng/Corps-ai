const test=require("node:test");
const assert=require("node:assert/strict");
const{
  MODEL_CATALOG,PLANS,canUseModel,buildWindows,checkQuota,estimateInputTokens,validateMessages,compactMessages,calculateWeightedTokens
}=require("../src/policy");

test("catalog contains the 20 requested models and all IDs are unique",()=>{
  assert.equal(MODEL_CATALOG.length,20);
  assert.equal(new Set(MODEL_CATALOG.map(model=>model.id)).size,20);
});

test("free access is restricted to the OpenRouter :free model",()=>{
  assert.equal(canUseModel("google/gemma-4-26b-a4b-it:free","free"),true);
  assert.equal(canUseModel("deepseek/deepseek-v4.1-flash","free"),false);
  assert.equal(canUseModel("openai/gpt-6.3-astra","standard"),false);
  assert.equal(canUseModel("openai/gpt-6.3-astra","ultra"),true);
});

test("quota windows use fixed UTC two-hour, day, week, and month buckets",()=>{
  const windows=buildWindows(Date.UTC(2026,11,25,13,49));
  assert.deepEqual(windows.map(window=>window.period),["twoHours","day","week","month"]);
  assert.equal(new Date(windows[1].startMs).toISOString(),"2026-12-25T00:00:00.000Z");
  assert.equal(new Date(windows[2].startMs).getUTCDay(),1);
  assert.equal(new Date(windows[3].startMs).toISOString(),"2026-12-01T00:00:00.000Z");
});

test("the first exhausted quota window blocks a request",()=>{
  const windows=buildWindows().map(window=>({...window,data:{usedWeightedTokens:PLANS.standard.limits[window.period]}}));
  const result=checkQuota("standard",windows,1,1);
  assert.equal(result.allowed,false);
  assert.equal(result.reason,"quota");
});

test("monthly API spend is capped at 30 percent of the plan price",()=>{
  assert.deepEqual([PLANS.standard.apiBudgetFcfa,PLANS.pro.apiBudgetFcfa,PLANS.ultra.apiBudgetFcfa],[900,4500,10500]);
  const windows=buildWindows().map(window=>({...window,data:window.period==="month"?{usedCostFcfa:899}:undefined}));
  assert.deepEqual(checkQuota("standard",windows,1,2),{allowed:false,reason:"budget",period:"month",plan:"standard"});
});

test("the gateway rejects image payloads and accepts text-only tool messages",()=>{
  assert.throws(()=>validateMessages([{role:"user",content:[{type:"image_url",image_url:{url:"data:image/png;base64,abc"}}]}]),error=>error.code==="images_not_supported");
  assert.throws(()=>validateMessages([{role:"user",content:"data:image/png;base64,abc"}]),error=>error.code==="invalid_messages");
  assert.deepEqual(validateMessages([{role:"tool",tool_call_id:"call_1",content:"done"}]),[{role:"tool",tool_call_id:"call_1",content:"done"}]);
});

test("history is compacted and weighted reasoning tokens are included",()=>{
  const messages=[{role:"system",content:"instructions"},...Array.from({length:16},(_,i)=>({role:i%2?"assistant":"user",content:"message "+i+" ".repeat(1400)}))];
  const compacted=compactMessages(messages,3000);
  assert.ok(compacted.length<messages.length);
  assert.match(compacted[1].content,/Résumé automatique/);
  assert.equal(calculateWeightedTokens(10,20,5,4),140);
  assert.ok(estimateInputTokens(compacted)<=3000);
  assert.ok(estimateInputTokens(compacted,[{type:"function",function:{name:"tool",parameters:{type:"object"}}}])>estimateInputTokens(compacted));
});
