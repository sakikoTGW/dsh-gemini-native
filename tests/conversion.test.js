import assert from 'node:assert/strict';
import { test } from 'node:test';
import { importHost } from '../src/host.js';
import { blockDigest, convertRequest, convertResponse, imageTarget, mapUsage, REPLAY_FORMAT } from '../src/conversion.js';
import { streamGoogle } from '../src/google-transport.js';

// Standard Node runs the portable behavior tests. The installed DSH runtime
// additionally sends EVERY converted output chunk through its real accumulator.
const hostRuntime = Boolean(process.versions.electron && process.env.DSH_INSTALL_DIR);
const host = hostRuntime ? await importHost('@deepseek-ai/dsh-llm') : undefined;
const modelId = 'unlisted-future-model';
const provider = 'test-native-provider';
const textModel = { id: modelId, input: ['text'] };
const imageModel = { id: modelId, input: ['text', 'image'] };
const limits = { requestImagePixelBudget: 10000, requestImageMaxBytes: 1024, maxRequestImages: 10, maxRequestImageBytes: 10000 };
const options = (messages, rest = {}) => ({ provider, model: modelId, messages, ...rest });
const source = (events) => (async function* () { yield* events; })();
const partEvent = (part, candidateIndex = 0) => ({ type: 'part', part, candidateIndex });
const finished = (reason = 'STOP', rest = {}) => ({ type: 'finish', reason, ...rest });
const user = (text = 'question') => ({ role: 'user', content: [{ type: 'text', text }] });
const toolResult = (id, text, isError = false) => ({ role: 'tool', toolCallId: id, content: text === undefined ? [] : [{ type: 'text', text }], isError });

function assertLossless(chunk) {
  // Unlike stringify alone, structural equality detects undefined properties,
  // sparse arrays, nonfinite numbers and other lossy provider metadata.
  assert.deepEqual(chunk, JSON.parse(JSON.stringify(chunk)), 'every DSH chunk must survive a JSON round trip without loss');
}
async function response(events, model = modelId) {
  const chunks = [];
  const accumulator = host ? new host.AssistantStreamAccumulator() : undefined;
  const assembler = host ? new host.BlockAssembler() : undefined;
  for await (const chunk of convertResponse(events, model)) {
    assertLossless(chunk);
    const snapshot = accumulator?.push({ time: chunks.length, chunk });
    assembler?.push(snapshot.chunk);
    chunks.push(chunk);
  }
  const finish = chunks.findLast((chunk) => chunk.type === 'finish');
  const blocks = assembler?.blocks() ?? chunks.filter((chunk) => chunk.type === 'block-end').map((chunk) => chunk.block);
  const replayState = assembler?.replayState ?? finish?.replayState;
  const message = assembler
    ? assembler.message({ provider, model, ...(replayState ? { replayState } : {}) })
    : { role: 'assistant', content: blocks, source: { kind: 'model', provider, model, ...(replayState ? { replayState } : {}) } };
  return { chunks, blocks, finish, message, assembler, accumulator };
}

function attachment(id = 'sha256:test-image') {
  return { attachmentId: id, width: 200, height: 100, mediaType: 'image/png', name: 'diagram.png' };
}
function attachmentServices(data = Uint8Array.of(1, 2, 3)) {
  const calls = [];
  return {
    calls,
    attachments: { async readImageRequest(ref, target, signal) { calls.push({ ref, target, signal }); return { data, mediaType: 'image/png', width: target.width, height: target.height }; } },
    resolveImageAccess: () => ({ readonlyPath: 'read-only/diagram.png' }),
    requestImageHandleText: (ref, version) => `Image ${ref.attachmentId}; ${version.width}x${version.height}px.`,
    offloadedImageText: (ref) => `Omitted ${ref.attachmentId}`,
  };
}

// Run with ELECTRON_RUN_AS_NODE=1 and the installed DSH executable to exercise
// the real strict persistence boundary; the explicit skip is visible on Node.
test('installed DSH AssistantStreamAccumulator integration is enabled', {
  skip: hostRuntime ? false : 'Requires the installed DSH runtime with ELECTRON_RUN_AS_NODE=1; portable tests still run below.',
}, async () => {
  const result = await response(source([partEvent({ text: 'persisted' }), finished()]));
  assert.ok(result.accumulator instanceof host.AssistantStreamAccumulator);
  assert.equal(result.assembler.blocks()[0].text, 'persisted');
  assert.equal(result.assembler.replayState.response.format, REPLAY_FORMAT);
});

test('absent response IDs never produce undefined in durable finish metadata', async () => {
  const result = await response(source([partEvent({ text: 'answer' }), finished()]));
  assert.equal(Object.hasOwn(result.finish.replayState.response, 'responseId'), false);
  assert.deepEqual(result.finish.reason, { kind: 'stop' });
});

test('signed text and signature-only prefixes keep exact native ordering through DSH replay', async () => {
  const parts = [
    { text: '', thoughtSignature: 'prefix-signature' },
    { text: 'checking', thought: true, thoughtSignature: 'thought-signature' },
    { thoughtSignature: 'thought-tail' },
    { text: 'an' },
    { text: '' },
    { text: 'swer', thoughtSignature: 'text-signature' },
    { thoughtSignature: 'text-tail' },
  ];
  const result = await response(source([...parts.map((part) => partEvent(part)), finished('STOP', { responseId: 'response-42' })]));
  assert.deepEqual(result.blocks.map((block) => block.type), ['reasoning', 'text']);
  assert.deepEqual(result.blocks.map((block) => block.text), ['checking', 'answer']);
  const native = await convertRequest(options([user(), result.message]), textModel, limits);
  assert.deepEqual(native.contents[1].parts, parts);
  assert.equal(result.finish.replayState.response.responseId, 'response-42');
});

test('parallel signed calls and their tool results remain associated over multiple turns', async () => {
  const parts = [
    { thoughtSignature: 'before-call' },
    { functionCall: { id: 'call-a', name: 'inspect', args: { path: 'a', nested: [1, true] } }, thoughtSignature: 'signed-a' },
    { thoughtSignature: 'between-calls' },
    { functionCall: { id: 'call-b', name: 'inspect', args: { path: 'b' } }, thoughtSignature: 'signed-b' },
  ];
  const first = await response(source([...parts.map((part) => partEvent(part)), finished()]));
  assert.equal(first.finish.reason.kind, 'tool-calls');
  const firstHistory = [user(), first.message, toolResult('call-b', 'failed b', true), toolResult('call-a', 'read a')];
  const request = await convertRequest(options(firstHistory), textModel, limits);
  assert.deepEqual(request.contents[1].parts, parts);
  assert.deepEqual(request.contents[2].parts, [
    { functionResponse: { id: 'call-b', name: 'inspect', response: { error: 'failed b' } } },
    { functionResponse: { id: 'call-a', name: 'inspect', response: { output: 'read a' } } },
  ]);
  const nextPart = { functionCall: { id: 'call-c', name: 'finish', args: {} }, thoughtSignature: 'signed-c' };
  const second = await response(source([partEvent(nextPart), finished()]));
  const replay = await convertRequest(options([...firstHistory, second.message, toolResult('call-c')]), textModel, limits);
  assert.deepEqual(replay.contents[3].parts, [nextPart]);
  assert.deepEqual(replay.contents[4].parts, [{ functionResponse: { id: 'call-c', name: 'finish', response: { output: '(no output)' } } }]);
});

test('provider calls without native IDs get a local DSH correlation ID without inventing a native ID', async () => {
  const part = { functionCall: { name: 'lookup', args: { key: 'x' } }, thoughtSignature: 'opaque' };
  const result = await response(source([partEvent(part), finished()]));
  const id = result.blocks[0].id;
  assert.ok(id);
  const request = await convertRequest(options([user(), result.message, toolResult(id, 'value')]), textModel, limits);
  assert.deepEqual(request.contents[1].parts, [part]);
  assert.deepEqual(request.contents[2].parts[0].functionResponse, { name: 'lookup', response: { output: 'value' } });
});

test('edited block digests drop stale native signatures and detached trailing parts', async () => {
  const signed = { functionCall: { id: 'original-id', name: 'lookup', args: { key: 'old' } }, thoughtSignature: 'old-signature' };
  const result = await response(source([partEvent(signed), finished()]));
  const changed = structuredClone(result.message);
  changed.content[0].arguments = '{"key":"new"}';
  changed.source.replayState.response.trailingParts.push({ thoughtSignature: 'stale-detached-signature' });
  const request = await convertRequest(options([user(), changed, toolResult(changed.content[0].id, 'new result')]), textModel, limits);
  assert.deepEqual(request.contents[1].parts, [{ functionCall: { name: 'lookup', args: { key: 'new' } } }]);
  assert.deepEqual(request.contents[2].parts[0].functionResponse, { name: 'lookup', response: { output: 'new result' } });
});

test('foreign models, providers and replay formats never replay private thoughts or signatures', async () => {
  const result = await response(source([
    partEvent({ text: 'private', thought: true, thoughtSignature: 'private-thought' }),
    partEvent({ functionCall: { id: 'native-id', name: 'lookup', args: { q: 1 } }, thoughtSignature: 'private-call' }),
    finished(),
  ]));
  for (const mutate of [
    (message) => { message.source.model = 'another-model'; },
    (message) => { message.source.provider = 'another-provider'; },
    (message) => { message.source.replayState.response.format = 'unsupported-format'; },
  ]) {
    const message = structuredClone(result.message);
    mutate(message);
    const request = await convertRequest(options([user(), message, toolResult(message.content[1].id, 'ok')]), textModel, limits);
    assert.deepEqual(request.contents[1].parts, [{ functionCall: { name: 'lookup', args: { q: 1 } } }]);
    assert.equal(request.contents[2].parts[0].functionResponse.id, undefined);
  }
});

test('tool results without a matching retained call fail clearly', async () => {
  await assert.rejects(convertRequest(options([user(), toolResult('missing', 'result')]), textModel, limits), /no matching assistant call/);
});

test('tool result images remain inside the matching FunctionResponse and serialize with the real SDK', { timeout: 3000 }, async (t) => {
  const callPart = { functionCall: { id: 'image-call', name: 'render', args: {} }, thoughtSignature: 'signed-render' };
  const previous = await response(source([partEvent(callPart), finished()]));
  const ref = attachment();
  const services = attachmentServices();
  const input = options([user(), previous.message, { role: 'tool', toolCallId: 'image-call', content: [{ type: 'text', text: 'Rendered chart' }, { type: 'image', attachment: ref }] }], {
    tools: [{ name: 'render', description: 'render', parameters: { type: 'object' } }],
  });
  const native = await convertRequest(input, imageModel, limits, services);
  const toolParts = native.contents[2].parts;
  assert.equal(toolParts.length, 1);
  assert.deepEqual(toolParts[0].functionResponse.parts, [{ inlineData: { mimeType: 'image/png', data: 'AQID' } }]);
  assert.match(toolParts[0].functionResponse.response.output, /Rendered chart/);
  assert.equal(toolParts[0].functionResponse.id, 'image-call');
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests++;
    assert.equal(new URL(url).hostname, 'google-conversion.invalid');
    const body = JSON.parse(init.body);
    assert.deepEqual(body.contents, native.contents);
    assert.equal(body.toolConfig?.functionCallingConfig?.streamFunctionCallArguments, undefined);
    return new Response(`data: ${JSON.stringify({ candidates: [{ index: 0, content: { parts: [{ text: 'chart read' }] }, finishReason: 'STOP' }] })}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  });
  const answer = await response(streamGoogle({ ...native, apiKey: 'local-test-placeholder', baseURL: 'https://google-conversion.invalid', apiVersion: 'v1beta' }));
  assert.equal(requests, 1);
  assert.equal(answer.blocks[0].text, 'chart read');
});

test('user image versions are resized once per attachment and counted per occurrence', async () => {
  const ref = attachment();
  const services = attachmentServices();
  const caller = new AbortController();
  const native = await convertRequest(options([{ role: 'user', content: [{ type: 'image', attachment: ref }, { type: 'image', attachment: ref }] }], { signal: caller.signal }), imageModel, limits, services);
  assert.equal(services.calls.length, 1);
  assert.equal(services.calls[0].signal, caller.signal);
  assert.deepEqual(services.calls[0].target, imageTarget(ref, limits));
  assert.equal(services.calls[0].target.width * services.calls[0].target.height <= limits.requestImagePixelBudget, true);
  assert.equal(native.contents[0].parts.filter((part) => part.inlineData).length, 2);
});

test('image overflow reports the exact oldest occurrence prefix that must be offloaded', async () => {
  const ref = attachment();
  const images = Array.from({ length: 3 }, () => ({ type: 'image', attachment: ref }));
  for (const [budget, expected] of [[{ maxRequestImages: 1 }, 2], [{ maxRequestImageBytes: 4 }, 2], [{ maxRequestImageBytes: 8 }, 1]]) {
    await assert.rejects(convertRequest(options([{ role: 'user', content: images }]), imageModel, { ...limits, ...budget }, attachmentServices()), (error) => {
      assert.equal(error.code, 'IMAGE_OFFLOAD_REQUIRED');
      assert.equal(error.offloadImages, expected);
      return true;
    });
  }
});

test('offloaded images use logged placeholders without reading attachment bytes', async () => {
  const ref = attachment();
  const native = await convertRequest(options([{ role: 'user', content: [{ type: 'image', attachment: ref, offloaded: true }] }]), textModel, limits, { offloadedImageText: () => 'saved offload placeholder' });
  assert.deepEqual(native.contents[0].parts, [{ text: 'saved offload placeholder' }]);
  await assert.rejects(convertRequest(options([{ role: 'user', content: [{ type: 'image', attachment: ref }] }]), textModel, limits), /does not declare image input/);
});

test('unsupported history blocks cannot silently disappear from the visible request', async () => {
  await assert.rejects(convertRequest(options([{ role: 'user', content: [{ type: 'future-content' }] }]), textModel, limits), /Unsupported user or tool content/);
  await assert.rejects(convertRequest(options([{ role: 'user', content: [{ type: 'file', attachment: {} }] }]), textModel, limits), /projected to text/);
});

test('configured reasoning values and tool schemas are passed without a fixed effort list', async () => {
  const model = { ...textModel, reasoning: { parameter: 'thinkingLevel', efforts: { custom: 'XHIGH', future: 'FUTURE_NATIVE_LEVEL' }, defaultEffort: 'custom' } };
  const request = await convertRequest(options([user()], { reasoningEffort: 'future', maxTokens: 123, temperature: 0, stop: ['END'], tools: [
    { name: 'active', description: 'active tool', parameters: { type: 'object', properties: { n: { type: 'number' } } } },
    { name: 'deferred', description: 'not active', parameters: { type: 'object' }, deferLoading: true },
  ] }), model, limits);
  assert.deepEqual(request.config.thinkingConfig, { includeThoughts: true, thinkingLevel: 'FUTURE_NATIVE_LEVEL' });
  assert.equal(request.config.maxOutputTokens, 123);
  assert.equal(request.config.temperature, 0);
  assert.deepEqual(request.config.stopSequences, ['END']);
  assert.deepEqual(request.config.tools[0].functionDeclarations.map((tool) => tool.name), ['active']);
  await assert.rejects(convertRequest(options([user()], { reasoningEffort: 'undeclared' }), model, limits), /not declared/);
  const budgetModel = { ...textModel, reasoning: { parameter: 'thinkingBudget', efforts: { zero: 0 }, defaultEffort: 'zero' } };
  assert.deepEqual((await convertRequest(options([user()]), budgetModel, limits)).config.thinkingConfig, { includeThoughts: true, thinkingBudget: 0 });
});

test('usage snapshots preserve disjoint cache and reasoning counts without adding successive chunks', async () => {
  const first = { promptTokenCount: 10, cachedContentTokenCount: 4, candidatesTokenCount: 1, totalTokenCount: 11 };
  const last = { promptTokenCount: 10, cachedContentTokenCount: 4, candidatesTokenCount: 3, thoughtsTokenCount: 2, totalTokenCount: 15 };
  assert.deepEqual(mapUsage(last), { inputTokens: 6, outputTokens: 5, totalTokens: 15, cacheReadTokens: 4, reasoningTokens: 2 });
  const result = await response(source([{ type: 'usage', usage: first }, partEvent({ text: 'answer' }), { type: 'usage', usage: last }, finished()]));
  assert.deepEqual(result.chunks.filter((chunk) => chunk.type === 'usage').map((chunk) => chunk.usage), [mapUsage(first), mapUsage(last)]);
  if (host) assert.deepEqual(result.assembler.usage, mapUsage(last));
  assert.equal(result.chunks.at(-1).type, 'finish');
});

test('CONTINUATION is a visible output cap with checkpoint replay and no SDK follow-up request', { timeout: 3000 }, async (t) => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(new URL(url).hostname, 'google-conversion.invalid');
    if (++requests > 1) throw new Error('hidden continuation request');
    const chunk = { candidates: [{ index: 0, content: { parts: [{ text: 'capped', thoughtSignature: 'signature' }] }, finishReason: 'CONTINUATION', continuationToken: 'visible-checkpoint' }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3, totalTokenCount: 5 } };
    return new Response(`data: ${JSON.stringify(chunk)}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  });
  const result = await response(streamGoogle({ model: modelId, contents: 'hello', config: { maxOutputTokens: 3, automaticContinuation: true }, apiKey: 'local-placeholder', baseURL: 'https://google-conversion.invalid', apiVersion: 'v1beta' }));
  assert.equal(requests, 1);
  assert.equal(result.finish.reason.kind, 'max-tokens');
  assert.equal(result.finish.replayState.response.nativeFinishReason, 'CONTINUATION');
  assert.equal(result.finish.replayState.response.continuationToken, 'visible-checkpoint');
  assert.deepEqual(result.chunks.slice(-2).map((chunk) => chunk.type), ['block-end', 'finish']);
  assert.ok(result.chunks.findIndex((chunk) => chunk.type === 'usage') < result.chunks.length - 1);
  const replay = await convertRequest(options([user(), result.message]), textModel, limits);
  assert.deepEqual(replay.contents[1].parts, [{ text: 'capped', thoughtSignature: 'signature' }]);
});

test('empty, reasoning-only and safety stops yield explicit failure terminals', async () => {
  for (const [events, code] of [
    [[finished()], 'EMPTY_RESPONSE'],
    [[partEvent({ text: 'private', thought: true }), finished()], 'EMPTY_RESPONSE'],
    [[finished('SAFETY', { promptFeedback: { blockReason: 'SAFETY' } })], 'CONTENT_REFUSED'],
  ]) {
    const result = await response(source(events));
    assert.equal(result.finish.reason.kind, 'error');
    assert.equal(result.finish.reason.failure.code, code);
    assert.equal(result.finish.replayState, undefined);
  }
});

test('only the primary candidate contributes blocks', async () => {
  const result = await response(source([partEvent({ text: 'unselected' }, 1), partEvent({ text: 'selected' }), finished()]));
  assert.equal(result.blocks.length, 1);
  assert.equal(result.blocks[0].text, 'selected');
});

test('conversion stops at one terminal and closes an upstream generator', async () => {
  let closed = false;
  const events = (async function* () {
    try {
      yield partEvent({ text: 'done' });
      yield finished();
      throw new Error('must not read beyond terminal');
    } finally { closed = true; }
  })();
  const result = await response(events);
  assert.equal(closed, true);
  assert.equal(result.chunks.filter((chunk) => chunk.type === 'finish').length, 1);
  assert.equal(result.chunks.at(-1).type, 'finish');
});

test('missing terminals and unsupported image or partial-call output fail instead of disappearing', async () => {
  await assert.rejects(response(source([partEvent({ text: 'incomplete' })])), /without a finish event/);
  await assert.rejects(response(source([partEvent({ inlineData: { mimeType: 'image/png', data: 'AQID' }, thoughtSignature: 'image-signature' })])), /Unsupported non-text model output/);
  await assert.rejects(response(source([partEvent({ functionCall: { name: 'partial', partialArgs: [{ jsonPath: '$.x', numberValue: 1 }], willContinue: true } })])), /partial function-call/);
});

test('real DSH max-token assembly drops unexecutable calls and their replay metadata together', {
  skip: hostRuntime ? false : 'Requires the installed DSH runtime to verify its actual max-token block pruning.',
}, async () => {
  const result = await response(source([
    partEvent({ text: 'partial answer', thoughtSignature: 'text-signature' }),
    partEvent({ functionCall: { id: 'not-dispatched', name: 'lookup', args: {} }, thoughtSignature: 'tool-signature' }),
    finished('MAX_TOKENS'),
  ]));
  assert.deepEqual(result.blocks.map((block) => block.type), ['text']);
  assert.equal(result.message.source.replayState.blocks.length, 1);
  assert.equal(result.message.source.replayState.blocks[0].digest, blockDigest(result.blocks[0]));
  const replay = await convertRequest(options([user(), result.message]), textModel, limits);
  assert.deepEqual(replay.contents[1].parts, [{ text: 'partial answer', thoughtSignature: 'text-signature' }]);
});
