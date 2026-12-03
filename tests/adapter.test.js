import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdapter, failureOf } from '../src/adapter.js';
const base={provider:'route',displayName:'Native test',apiKeyRef:'TEST_REF',baseURL:'https://adapter.invalid/v1beta',requestTimeoutMs:1000,discoveryTimeoutMs:1000,catalogTtlMs:300000,modelOverrides:{},requestImagePixelBudget:100,requestImageMaxBytes:100,maxRequestImageBytes:1000,maxRequestImages:2};
const metadata={future:{input:['text','image'],reasoning:{parameter:'thinkingLevel',efforts:{xhigh:'XHIGH'}}}};
const host={LlmAdapter:class {},attributionHeaders:()=>({'x-test-attribution':'present'}),resolveRetryPolicy:value=>value};
const raw={name:'models/future',displayName:'Discovered future',inputTokenLimit:10000,outputTokenLimit:2000,supportedGenerationMethods:['generateContent']};
const collect=async stream=>{const out=[];for await(const chunk of stream)out.push(chunk);return out;};
const request={provider:'route',model:'future',messages:[{role:'user',content:[{type:'text',text:'test'}]}]};
const sse=value=>new Response(`data: ${JSON.stringify(value)}\n\n`,{headers:{'content-type':'text/event-stream'}});
function make(config=()=>base,services={}) {return createAdapter(host,{resolveKey:async()=>'local-fake-key',fetch:async()=>Response.json(raw),...services},config,metadata);}

test('native SDK receives discovered reasoning value and attribution; prepared calls bind their configuration',async t=>{
  let config={...base};
  const adapter=make(()=>config);
  const prepared=await adapter.prepareCall('route','future');
  assert.deepEqual(prepared.model.inputModalities,['text','image']);assert.deepEqual(prepared.model.reasoning.efforts,[{id:'xhigh',name:'xhigh'}]);
  config={...base,baseURL:'https://changed.invalid/v1beta',apiKeyRef:'NEW_REF',modelOverrides:{future:{reasoning:null}}};
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    assert.equal(new URL(url).hostname,'adapter.invalid');
    assert.equal(new Headers(init.headers).get('x-test-attribution'),'present');
    const body=JSON.parse(init.body);assert.equal(body.generationConfig.thinkingConfig.thinkingLevel,'XHIGH');
    return sse({candidates:[{content:{parts:[{text:'ok'}]},finishReason:'STOP'}]});
  });
  const chunks=await collect(prepared.stream({...request,reasoningEffort:'xhigh'}));assert.equal(chunks.at(-1).reason.kind,'stop');assert.equal(chunks.find(x=>x.type==='text-delta').text,'ok');
});
test('unsupported effort is rejected before any inference HTTP request',async t=>{
  const adapter=make();const prepared=await adapter.prepareCall('route','future');
  t.mock.method(globalThis,'fetch',()=>{throw Error('must not fetch');});
  const chunks=await collect(prepared.stream({...request,reasoningEffort:'max'}));assert.equal(chunks.at(-1).reason.kind,'error');assert.match(chunks.at(-1).reason.failure.message,/not declared/);
});
test('request deadline remains TIMEOUT even when the Google SDK wraps it as AbortError',async t=>{
  const adapter=make(()=>({...base,requestTimeoutMs:20}));const prepared=await adapter.prepareCall('route','future');
  t.mock.method(globalThis,'fetch',async(_url,init)=>new Response(new ReadableStream({start(controller){init.signal.addEventListener('abort',()=>controller.error(new DOMException('SDK body aborted','AbortError')),{once:true});}}),{headers:{'content-type':'text/event-stream'}}));
  // AbortSignal.timeout is unref'ed; keep the test process alive while its real
  // local SDK body read awaits the deadline.
  const alive=setTimeout(()=>{},1000);
  try{const chunks=await collect(prepared.stream(request));assert.deepEqual(chunks.at(-1).reason.kind,'error');assert.equal(chunks.at(-1).reason.failure.code,'TIMEOUT');}finally{clearTimeout(alive);}
});
test('caller cancellation remains aborted and missing credentials retain actionable errors',async t=>{
  const adapter=make();const prepared=await adapter.prepareCall('route','future');
  const caller=new AbortController();caller.abort();
  const chunks=await collect(prepared.stream({...request,signal:caller.signal}));assert.equal(chunks.at(-1).reason.kind,'aborted');
  const missing=make(()=>base,{resolveKey:async()=>{throw Object.assign(Error('Configure TEST_REF'),{code:'MISSING_CREDENTIAL'});}});
  const result=await collect(missing.streamPrepared(request,{config:base}, {id:'future',...metadata.future}));assert.equal(result.at(-1).reason.failure.code,'MISSING_CREDENTIAL');
});
test('discovery failure remains inspectable and API errors redact credentials',async()=>{
  const adapter=make(()=>base,{fetch:async()=>new Response('',{status:403})});
  assert.deepEqual(await adapter.listModels('route'),[]);assert.equal((await adapter.inspect()).error.code,'AUTH');
  const failure=failureOf(Object.assign(Error('key=local-fake-key?key=local-fake-key'),{status:429}),'local-fake-key');assert.equal(failure.code,'RATE_LIMIT');assert.doesNotMatch(failure.message,/local-fake-key/);
  assert.equal(failureOf(Object.assign(Error('missing'),{failure:{code:'INVALID_CREDENTIAL',message:'credential invalid'}})).code,'INVALID_CREDENTIAL');
});
