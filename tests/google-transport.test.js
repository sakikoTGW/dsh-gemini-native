import assert from 'node:assert/strict';
import { test } from 'node:test';
import { streamGoogle } from '../src/google-transport.js';

const request = (overrides = {}) => ({
  apiKey: 'local-test-key-not-a-secret',
  model: 'arbitrary-future-model',
  baseURL: 'https://google-transport.invalid',
  apiVersion: 'v1beta',
  contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
  ...overrides,
});
const encodeEvent = (chunk) => new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`);
const sse = (...chunks) => new Response(
  new Blob(chunks.map(encodeEvent)),
  { headers: { 'content-type': 'text/event-stream' } },
);
const collect = async (stream) => {
  const events = [];
  for await (const event of stream) events.push(event);
  return events;
};
function intercept(t, callback) {
  return t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(new URL(url).hostname, 'google-transport.invalid', 'every request is intercepted locally');
    return callback(url, init);
  });
}

// These exercise the installed Google SDK's real serialization, SSE decoding,
// errors and abort propagation; fetch never delegates to a network implementation.
test('Google transport with the actual SDK and locally intercepted fetch', { timeout: 15000 }, async (t) => {
  await t.test('arbitrary model, XHIGH, image and signed function history survive the wire roundtrip', async (t) => {
    const signature = 'c2lnbmF0dXJlLWJ5dGVz';
    const image = { inlineData: { mimeType: 'image/png', data: 'aW1hZ2UtYnl0ZXM=' } };
    const call = { functionCall: { id: 'call-opaque-7', name: 'inspect', args: { nested: { n: 7 }, values: [true, null, '值'] } }, thoughtSignature: signature };
    const thought = { text: 'checking', thought: true, thoughtSignature: signature };
    const contents = [
      { role: 'user', parts: [{ text: 'describe' }, image] },
      { role: 'model', parts: [thought, call] },
      { role: 'user', parts: [{ functionResponse: { id: 'call-opaque-7', name: 'inspect', response: { ok: true } } }] },
    ];
    const fetchMock = intercept(t, (url, init) => {
      assert.equal(new URL(url).pathname, '/v1beta/models/arbitrary-future-model:streamGenerateContent');
      assert.equal(new URL(url).searchParams.get('alt'), 'sse');
      assert.equal(new Headers(init.headers).get('x-test-attribution'), 'provided-by-root');
      const body = JSON.parse(init.body);
      assert.deepEqual(body.contents, contents);
      assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, 'XHIGH');
      assert.equal(body.generationConfig.thinkingConfig.includeThoughts, true);
      assert.equal(body.generationConfig.maxOutputTokens, 123);
      return sse(
        { candidates: [{ index: 0, content: { role: 'model', parts: [thought, call, image, { text: 'result' }] }, finishReason: 'STOP' }], responseId: 'response-7', modelVersion: 'server-version' },
        { usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 8, thoughtsTokenCount: 3, totalTokenCount: 16 } },
      );
    });
    const config = { maxOutputTokens: 123, thinkingConfig: { thinkingLevel: 'XHIGH', includeThoughts: true } };
    const events = await collect(streamGoogle(request({ contents, config, headers: { 'x-test-attribution': 'provided-by-root' } })));
    assert.deepEqual(events.filter((event) => event.type === 'part').map((event) => event.part), [thought, call, image, { text: 'result' }]);
    assert.deepEqual(events.map((event) => event.type), ['part', 'part', 'part', 'part', 'usage', 'finish']);
    assert.equal(events.at(-1).reason, 'STOP');
    assert.equal(events.at(-1).responseId, 'response-7');
    assert.equal(events.at(-1).modelVersion, 'server-version');
    assert.equal(events.at(-2).usage.thoughtsTokenCount, 3);
    assert.equal(fetchMock.mock.callCount(), 1);
    assert.deepEqual(config, { maxOutputTokens: 123, thinkingConfig: { thinkingLevel: 'XHIGH', includeThoughts: true } });
  });

  await t.test('continuation token is visible and cannot start a hidden request even if enabled by the caller', async (t) => {
    let requests = 0;
    const fetchMock = intercept(t, () => {
      if (++requests > 1) throw new Error('hidden continuation request');
      return sse({
        candidates: [{ index: 0, content: { parts: [{ text: 'only this hop' }] }, finishReason: 'CONTINUATION', continuationToken: 'opaque-checkpoint' }],
        usageMetadata: { totalTokenCount: 17 },
      });
    });
    const events = await collect(streamGoogle(request({ config: { automaticContinuation: true } })));
    assert.equal(fetchMock.mock.callCount(), 1);
    assert.equal(events.at(-1).reason, 'CONTINUATION');
    assert.equal(events.at(-1).candidate.continuationToken, 'opaque-checkpoint');
    assert.deepEqual(events.map((event) => event.type), ['part', 'usage', 'finish']);
  });

  await t.test('CallableTools cannot execute a hidden tool loop', async (t) => {
    let executed = false;
    const fetchMock = intercept(t, () => sse({ candidates: [{ content: { parts: [{ functionCall: { id: 'tool-1', name: 'hidden', args: {} } }] }, finishReason: 'STOP' }] }));
    const events = await collect(streamGoogle(request({ config: {
      automaticFunctionCalling: { disable: false },
      tools: [{ tool: async () => ({ functionDeclarations: [{ name: 'hidden' }] }), callTool: async () => { executed = true; throw new Error('must not execute'); } }],
    } })));
    assert.equal(executed, false);
    assert.equal(fetchMock.mock.callCount(), 1);
    assert.equal(events[0].part.functionCall.id, 'tool-1');
  });

  await t.test('HTTP errors retain SDK status and the original API error body without retries', async (t) => {
    for (const status of [400, 429, 503]) {
      await t.test(String(status), async (t) => {
        const errorBody = { error: { code: status, status: 'ORIGINAL_ERROR', message: 'rejected locally' } };
        const fetchMock = intercept(t, () => new Response(JSON.stringify(errorBody), { status, headers: { 'content-type': 'application/json' } }));
        await assert.rejects(collect(streamGoogle(request({ config: { httpOptions: { retryOptions: { attempts: 10, initialDelay: 0.001 } } } }))), (error) => {
          assert.equal(error.name, 'ApiError');
          assert.equal(error.status, status);
          assert.deepEqual(JSON.parse(error.message), errorBody);
          return true;
        });
        assert.equal(fetchMock.mock.callCount(), 1);
      });
    }
  });

  await t.test('a stream API error after visible output throws and does not produce a finish', async (t) => {
    intercept(t, () => sse(
      { candidates: [{ content: { parts: [{ text: 'partial' }] } }] },
      { error: { code: 503, status: 'UNAVAILABLE', message: 'stream failure' } },
    ));
    const stream = streamGoogle(request());
    assert.equal((await stream.next()).value.part.text, 'partial');
    await assert.rejects(stream.next(), (error) => error.name === 'ApiError' && error.status === 503);
    assert.equal((await stream.next()).done, true);
  });

  await t.test('abort during a pending SDK body read propagates AbortError', async (t) => {
    const caller = new AbortController();
    let notifyRead;
    const reading = new Promise((resolve) => { notifyRead = resolve; });
    intercept(t, (_url, init) => new Response(new ReadableStream({
      start(controller) {
        init.signal.addEventListener('abort', () => controller.error(new DOMException('locally aborted', 'AbortError')), { once: true });
      },
      pull() { notifyRead(); },
    }), { headers: { 'content-type': 'text/event-stream' } }));
    const stream = streamGoogle(request({ signal: caller.signal }));
    const pending = stream.next();
    await reading;
    caller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
  });

  await t.test('consumer return aborts the live SDK connection and releases its reader', async (t) => {
    let fetchSignal;
    let body;
    let aborts = 0;
    intercept(t, (_url, init) => {
      fetchSignal = init.signal;
      body = new ReadableStream({
        start(controller) {
          controller.enqueue(encodeEvent({ candidates: [{ content: { parts: [{ text: 'first' }] } }] }));
          init.signal.addEventListener('abort', () => { aborts++; controller.error(new DOMException('closed', 'AbortError')); }, { once: true });
        },
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    });
    const stream = streamGoogle(request());
    assert.equal((await stream.next()).value.part.text, 'first');
    assert.equal(fetchSignal.aborted, false);
    assert.equal((await stream.return()).done, true);
    assert.equal(fetchSignal.aborted, true);
    assert.equal(aborts, 1);
    assert.equal(body.locked, false);
  });

  await t.test('consumer return also interrupts a pending next instead of waiting for more bytes', { timeout: 1500 }, async (t) => {
    let fetchSignal;
    let body;
    let notifyRead;
    const reading = new Promise((resolve) => { notifyRead = resolve; });
    intercept(t, (_url, init) => {
      fetchSignal = init.signal;
      body = new ReadableStream({
        start(controller) {
          init.signal.addEventListener('abort', () => controller.error(new DOMException('consumer closed', 'AbortError')), { once: true });
        },
        pull() { notifyRead(); },
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    });
    const stream = streamGoogle(request());
    const pending = stream.next();
    const aborted = assert.rejects(pending, { name: 'AbortError' });
    await reading;
    const closed = stream.return();
    assert.equal(fetchSignal.aborted, true, 'return aborts immediately, while next is still pending');
    await aborted;
    assert.equal((await closed).done, true);
    assert.equal(body.locked, false);
  });

  await t.test('pre-aborted callers never start fetch', async (t) => {
    const fetchMock = intercept(t, () => { throw new Error('must not fetch'); });
    const caller = new AbortController();
    caller.abort();
    await assert.rejects(collect(streamGoogle(request({ signal: caller.signal }))), { name: 'AbortError' });
    assert.equal(fetchMock.mock.callCount(), 0);
  });

  await t.test('a prompt safety block is a single visible terminal with usage first', async (t) => {
    intercept(t, () => sse({ promptFeedback: { blockReason: 'SAFETY', blockReasonMessage: 'blocked locally' }, usageMetadata: { promptTokenCount: 2 } }));
    const events = await collect(streamGoogle(request()));
    assert.deepEqual(events.map((event) => event.type), ['usage', 'finish']);
    assert.equal(events[1].reason, 'SAFETY');
    assert.equal(events[1].promptFeedback.blockReasonMessage, 'blocked locally');
  });

  await t.test('clean truncated output is an error rather than a successful finish', async (t) => {
    const fetchMock = intercept(t, () => sse({ candidates: [{ content: { parts: [{ text: 'truncated' }] } }] }));
    const stream = streamGoogle(request());
    assert.equal((await stream.next()).value.part.text, 'truncated');
    await assert.rejects(stream.next(), { code: 'GOOGLE_STREAM_INCOMPLETE' });
    assert.equal(fetchMock.mock.callCount(), 1);
  });
});

test('injected transport preserves object identity, error codes and closes its iterator', { timeout: 3000 }, async (t) => {
  await t.test('raw parts and usage are not reconstructed; all candidate indexes are retained', async () => {
    const part = { text: 'thought', thought: true, thoughtSignature: 'opaque', futurePartField: { value: 1 } };
    const usage = { totalTokenCount: 3, futureUsageField: 4 };
    let closed = false;
    const events = await collect(streamGoogle(request(), { clientFactory: async () => ({ models: {
      generateContentStream: async function* () {
        try {
          yield { candidates: [{ index: 3, content: { parts: [part] }, finishReason: 'MAX_TOKENS' }, { index: 0, finishReason: 'STOP' }], usageMetadata: usage };
          yield { candidates: [{ index: 0, finishReason: 'STOP' }], usageMetadata: usage };
        } finally { closed = true; }
      },
    } }) }));
    assert.equal(events[0].part, part);
    assert.equal(events[0].candidateIndex, 3);
    assert.equal(events[1].usage, usage);
    assert.equal(events.filter((event) => event.type === 'finish').length, 1);
    assert.equal(events.at(-1).reason, 'STOP');
    assert.equal(closed, true);
  });

  await t.test('an original transport error survives cleanup errors intact', async () => {
    const original = Object.assign(new Error('connection lost'), { code: 'ECONNRESET', status: 502 });
    const iterator = { next: async () => { throw original; }, return: async () => { throw new Error('cleanup failed'); }, [Symbol.asyncIterator]() { return this; } };
    await assert.rejects(collect(streamGoogle(request(), { clientFactory: () => ({ models: { generateContentStream: () => iterator } }) })), (error) => error === original);
  });

  await t.test('missing explicit keys fail before constructing an SDK client', async () => {
    let constructed = false;
    await assert.rejects(collect(streamGoogle(request({ apiKey: undefined }), { clientFactory: () => { constructed = true; } })), /explicit apiKey/);
    assert.equal(constructed, false);
  });
});
