import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ModelCatalog, validateBaseURL, validateCapability } from '../src/catalog.js';
import { convertCatalog } from '../scripts/sync-catalog.js';
const model = id => ({name:`models/${id}`,displayName:`Display ${id}`,inputTokenLimit:12345,outputTokenLimit:543,supportedGenerationMethods:['generateContent']});
const config = extra => ({baseURL:'https://discovery.invalid/v1beta',catalogTtlMs:300000,discoveryTimeoutMs:1000,discoveryMaxPages:3,modelOverrides:{},...extra});
const make = (options = {}) => new ModelCatalog({config:()=>config(),resolveKey:async()=>'test-key',capabilities:{future:{input:['text','image'],reasoning:{parameter:'thinkingLevel',efforts:{custom:'CUSTOM_WIRE'}}}},...options});

test('discovery paginates and exposes only admitted generation models with API capacities', async () => {
  const seen=[];
  const catalog=make({headers:()=>({'x-test-attribution':'yes'}),fetch:async(url,init)=>{
    const u=new URL(url);seen.push(u);
    assert.equal(new Headers(init.headers).get('x-goog-api-key'),'test-key');
    assert.equal(new Headers(init.headers).get('x-test-attribution'),'yes');
    assert.equal(init.redirect,'error');
    return Response.json(u.searchParams.get('pageToken') ? {models:[model('future')]} : {models:[model('unknown'),{name:'models/no-method-declaration'},{...model('embedding'),supportedGenerationMethods:['embedContent']}],nextPageToken:'opaque +/?'});
  }});
  const rows=await catalog.list();
  assert.deepEqual(rows.map(x=>x.id),['future']);assert.equal(rows[0].contextWindow,12345);assert.equal(rows[0].maxTokens,543);
  assert.deepEqual(rows[0].input,['text','image']);assert.deepEqual(rows[0].reasoning.efforts,{custom:'CUSTOM_WIRE'});
  assert.equal(seen[1].searchParams.get('pageToken'),'opaque +/?');
  rows[0].input.pop();assert.equal((await catalog.get('future')).input.length,2);
  await catalog.list();assert.equal(seen.length,2);
});
test('arbitrary model capabilities are enabled by an override, which takes priority over generated data',async()=>{
  const catalog=make({config:()=>config({modelOverrides:{future:{input:['text'],contextWindow:900,reasoning:null},newlyReleased:{input:['text','image'],reasoning:{parameter:'thinkingBudget',efforts:{adaptive:-1,custom:1024},defaultEffort:'custom'}}}}),fetch:async()=>Response.json({models:[model('future'),model('newlyReleased')]})});
  const rows=await catalog.list();assert.equal(rows[0].contextWindow,900);assert.equal(rows[0].reasoning,undefined);assert.deepEqual(rows[1].reasoning.efforts,{adaptive:-1,custom:1024});
});
test('unknown exact model rejects before credential or network access unless explicitly admitted',async()=>{
  const catalog=make({resolveKey:()=>{throw Error('must not resolve');}});
  await assert.rejects(catalog.get('unknown'),/Capabilities.*unknown/);
  const unknown=make({config:()=>config({exposeUnknownModels:true}),fetch:async()=>Response.json(model('unknown'))});
  const found=await unknown.get('unknown');assert.deepEqual(found.input,['text']);assert.equal(found.reasoning,undefined);
});
test('a failed refresh cannot replace the last complete catalog with one partial page',async()=>{
  let phase=0;
  const catalog=make({fetch:async()=>phase++===0?Response.json({models:[model('future')]}):Response.json({models:[],nextPageToken:'repeated'})});
  await catalog.list();await assert.rejects(catalog.list(undefined,{refresh:true}),/repeated/);
  assert.equal((await catalog.list())[0].id,'future');
});
test('page cap, HTTP errors and caller cancellation remain visible',async()=>{
  const capped=make({config:()=>config({discoveryMaxPages:1}),fetch:async()=>Response.json({nextPageToken:'more'})});
  await assert.rejects(capped.list(),/discoveryMaxPages/);
  const rejected=make({fetch:async()=>new Response('',{status:403})});await assert.rejects(rejected.list(),{status:403});
  const controller=new AbortController();controller.abort();await assert.rejects(rejected.list(controller.signal),{name:'AbortError'});
});
test('single-model resolution cache never pretends the complete catalog has been loaded',async()=>{
  let requests=0;
  const catalog=make({fetch:async(url)=>{requests++;return Response.json(new URL(url).pathname.endsWith('/future')?model('future'):{models:[model('future')]});}});
  await catalog.get('future');await catalog.get('future');assert.equal(requests,1);
  await catalog.list();assert.equal(requests,2);
});
test('capability sync derives only explicit metadata and accepts model ids without name rules',()=>{
  const result=convertCatalog({'google-generative-ai':{'chat:any':{id:'any-name',type:'chat',input:['text','image','audio'],thinkingLevelMap:{off:null,high:'HIGH',xhigh:'XHIGH',max:null}},'chat:no-efforts':{id:'no-efforts',type:'chat',input:['text']},'image':{id:'image',type:'image',input:['text']}}},'https://metadata.invalid/data');
  assert.deepEqual(result.models['any-name'].reasoning.efforts,{high:'HIGH',xhigh:'XHIGH'});assert.equal(result.models['no-efforts'].reasoning,undefined);assert.equal(result.models.image,undefined);
});
test('invalid capability typos, inheritance escapes and credential-bearing endpoints reject',()=>{
  for(const value of [null,[],{inputs:['image']},{input:[]},{input:['text','text']},{reasoning:{parameter:'thinkingLevel',efforts:{xhigh:'XHIGH'},defaultEffort:'toString'}},{reasoning:{parameter:'thinkingBudget',efforts:{low:-2}}}])assert.throws(()=>validateCapability(value));
  for(const url of ['file:///tmp/test','https://key:secret@example.com','https://example.com?key=secret','https://example.com/#fragment'])assert.throws(()=>validateBaseURL(url));
});
