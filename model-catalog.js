(function(root,factory){
  const catalog=factory();
  if(typeof module==="object"&&module.exports)module.exports=catalog;
  else root.CORPSAI_MODEL_CATALOG=catalog;
})(globalThis,()=>Object.freeze([
  {id:"deepseek/deepseek-v4.1-flash-1214",name:"DeepSeek V4.1 Flash 1214",company:"DeepSeek",minPlan:"standard",weight:1},
  {id:"deepseek/deepseek-v4.1-flash-1017",name:"DeepSeek V4.1 Flash 1017",company:"DeepSeek",minPlan:"standard",weight:1},
  {id:"deepseek/deepseek-v4.1-flash",name:"DeepSeek V4.1 Flash",company:"DeepSeek",minPlan:"standard",weight:1},
  {id:"deepseek/deepseek-v4-pro-0813",name:"DeepSeek V4 Pro 0813",company:"DeepSeek",minPlan:"pro",weight:15},
  {id:"anthropic/claude-opus-5.5",name:"Claude Opus 5.5",company:"Anthropic",minPlan:"pro",weight:15},
  {id:"anthropic/claude-opus-5.6",name:"Claude Opus 5.6",company:"Anthropic",minPlan:"ultra",weight:25},
  {id:"anthropic/claude-sonnet-5.5",name:"Claude Sonnet 5.5",company:"Anthropic",minPlan:"pro",weight:4},
  {id:"anthropic/claude-haiku-5.5",name:"Claude Haiku 5.5",company:"Anthropic",minPlan:"standard",weight:1},
  {id:"openai/gpt-6.3-astra",name:"GPT-6.3 Astra",company:"OpenAI",minPlan:"ultra",weight:25},
  {id:"openai/gpt-6.2-sol",name:"GPT-6.2 Sol",company:"OpenAI",minPlan:"pro",weight:4},
  {id:"openai/gpt-6.1-sol",name:"GPT-6.1 Sol",company:"OpenAI",minPlan:"standard",weight:1},
  {id:"openai/gpt-6-luna",name:"GPT-6 Luna",company:"OpenAI",minPlan:"standard",weight:1},
  {id:"google/gemini-4-neon",name:"Gemini 4 Neon",company:"Google",minPlan:"pro",weight:4},
  {id:"google/gemini-4-argon",name:"Gemini 4 Argon",company:"Google",minPlan:"standard",weight:1},
  {id:"google/gemini-3.8-flash",name:"Gemini 3.8 Flash",company:"Google",minPlan:"standard",weight:1},
  {id:"google/gemma-4-26b-a4b-it:free",name:"Gemma 4 26B A4B",company:"Google",minPlan:"free",weight:1},
  {id:"meta/muse-ember-1.1",name:"Muse Ember 1.1",company:"Meta",minPlan:"standard",weight:1},
  {id:"meta-llama/llama-4-maverick",name:"Llama 4 Maverick",company:"Meta",minPlan:"pro",weight:4},
  {id:"meta-llama/llama-3.3-70b-instruct",name:"Llama 3.3 70B Instruct",company:"Meta",minPlan:"standard",weight:1},
  {id:"meta-llama/llama-4-scout",name:"Llama 4 Scout",company:"Meta",minPlan:"pro",weight:4}
]));
