// Opt-in, billable integration check. No credentials are accepted as arguments
// or printed: the installed DSH credential provider resolves the saved reference.
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { importHost } from '../src/host.js';
if (process.env.DSH_GEMINI_LIVE_TEST !== '1') throw new Error('Set DSH_GEMINI_LIVE_TEST=1 to authorize two billable Google requests');
const { Context } = await importHost('@deepseek-ai/cordis');
const llm = await importHost('@deepseek-ai/dsh-llm');
const { default: Credentials } = await importHost('@deepseek-ai/dsh-credentials-local');
const { default: Attachments } = await importHost('@deepseek-ai/dsh-attachment-local');
const { default: SystemPrompt } = await importHost('@deepseek-ai/dsh-system-prompt');
const { ToolsService } = await importHost('@deepseek-ai/dsh-tools');
const plugin = await import('../index.js');
const artifacts = resolve('.test-artifacts/live');
await mkdir(artifacts, { recursive: true });
function png() {
  const crc = buffer => {
    let value = 0xffffffff;
    for (const byte of buffer) { value ^= byte; for (let i=0;i<8;i++) value=(value>>>1) ^ (value&1?0xedb88320:0); }
    return (value^0xffffffff)>>>0;
  };
  const chunk=(type,data)=>{
    const body=Buffer.concat([Buffer.from(type),data]);const size=Buffer.alloc(4);size.writeUInt32BE(data.length);const sum=Buffer.alloc(4);sum.writeUInt32BE(crc(body));return Buffer.concat([size,body,sum]);
  };
  const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(32,0);ihdr.writeUInt32BE(32,4);ihdr[8]=8;ihdr[9]=2;
  const raster=Buffer.alloc(32*(1+32*3));for(let row=0;row<32;row++)for(let col=0;col<32;col++)raster[row*97+1+col*3]=255;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ihdr),chunk('IDAT',deflateSync(raster)),chunk('IEND',Buffer.alloc(0))]);
}
const ctx=new Context();
try {
  await ctx.plugin(Credentials,{watch:false}).await();
  await ctx.plugin(Attachments,{dshHome:resolve(artifacts,'attachment-home')}).await();
  await ctx.plugin(llm.LlmRuntime).await();
  await ctx.plugin(SystemPrompt).await();
  await ctx.plugin(ToolsService).await();
  await ctx.plugin(plugin,{options:{requestTimeoutMs:60000,maxRetries:0,apiKeyRef:process.env.DSH_GEMINI_CREDENTIAL_REF||'GEMINI_API_KEY'}}).await();
  const discovered=await ctx.llm.listModels('gemini-native');
  let selected;
  for(const item of discovered){
    const info=await ctx.llm.resolveModelInfo('gemini-native',item.id);
    if((!process.env.DSH_GEMINI_MODEL||item.id===process.env.DSH_GEMINI_MODEL)&&info.reasoning?.efforts.some(effort=>effort.id==='xhigh')&&info.inputModalities?.includes('image')){selected=info;break;}
  }
  assert.ok(selected,'No discovered image model declares xhigh; set a verified capability override before this check');
  const route={provider:'gemini-native',model:selected.id,reasoningEffort:'xhigh',maxTokens:2048};
  const image=await ctx.attachments.saveImage({data:png(),mediaType:'image/png',name:'solid-color.png'});
  const user=llm.createUserMessage({content:[{type:'text',text:'Inspect the attached image. Call report_color exactly once with its dominant color as a lowercase English word. After the tool returns, reply only COLOR_OK if the result confirms that color. Do not call the tool again.'},{type:'image',attachment:image}],source:{kind:'prompt'}});
  const tools=[{name:'report_color',description:'Reports the color observed in the supplied image.',parameters:{type:'object',properties:{color:{type:'string'}},required:['color'],additionalProperties:false}}];
  const run=async(messages)=>{
    const assembler=new llm.BlockAssembler();const accumulator=new llm.AssistantStreamAccumulator();let i=0;
    for await(const chunk of ctx.llm.stream({...route,messages,tools})){const row=accumulator.push({time:i++,chunk});assembler.push(row.chunk);}
    if(!['stop','tool-calls'].includes(assembler.finish?.kind))throw new Error(`Live Google request failed: ${JSON.stringify(assembler.finish)}`);
    return {message:assembler.message({provider:route.provider,model:route.model,...(assembler.replayState?{replayState:assembler.replayState}:{})}),usage:assembler.usage,reason:assembler.finish};
  };
  const first=await run([user]);
  const calls=first.message.content.filter(block=>block.type==='tool-call');
  assert.equal(calls.length,1,'Expected one real function call');assert.equal(calls[0].name,'report_color');
  assert.equal(JSON.parse(calls[0].arguments).color.toLowerCase(),'red','Image vision should identify the generated red image');
  const signatureParts=first.message.source.replayState?.blocks?.flatMap(block=>block.parts||[])||[];
  assert.ok(signatureParts.some(part=>part.thoughtSignature),'Google must return a thought signature for the tool-call replay check');
  // A JSON round trip represents the persistence/restart boundary.
  const historyFile=resolve(artifacts,'signed-history.json');
  await writeFile(historyFile,JSON.stringify(first.message));
  const persisted=JSON.parse(await readFile(historyFile,'utf8'));
  const tool=llm.createToolResultMessage({callId:calls[0].id,content:[{type:'text',text:'Confirmed red.'}],isError:false});
  const second=await run([user,persisted,tool]);
  const answer=second.message.content.filter(block=>block.type==='text').map(block=>block.text).join('');
  assert.match(answer,/COLOR_OK/,'Signed second turn should receive and acknowledge the tool result');
  const report={model:route.model,provider:route.provider,reasoningEffort:route.reasoningEffort,discoveredModels:discovered.length,image:{width:image.width,height:image.height},toolCalls:calls.length,signedReplay:true,persistenceRoundTrip:true,answer,requests:2,firstUsage:first.usage??null,secondUsage:second.usage??null};
  await writeFile(resolve(artifacts,'report.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report,null,2));
} finally { await ctx.fiber.dispose(); }
