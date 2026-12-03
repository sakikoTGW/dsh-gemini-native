import { GoogleGenAI } from '@google/genai';

/**
 * Stream one visible Google request. Parts and usage are the SDK's native objects.
 * clientFactory(options) may return a client (or a Promise of one) with
 * models.generateContentStream(params), for callers that own the transport.
 */
export function streamGoogle(request, dependencies = {}) {
  const controller = new AbortController();
  const generator = generate(request, dependencies, controller);
  // AsyncGenerator.return() normally queues behind a pending next(). Interrupt
  // the network first so a stalled body read cannot prevent consumer cleanup.
  const returnGenerator = generator.return.bind(generator);
  generator.return = (value) => {
    controller.abort();
    return returnGenerator(value);
  };
  const throwGenerator = generator.throw.bind(generator);
  generator.throw = (error) => {
    controller.abort();
    return throwGenerator(error);
  };
  return generator;
}

async function* generate(request, dependencies, controller) {
  const { model, contents, config = {}, apiKey, baseURL, apiVersion, headers, signal } = request;
  if (typeof apiKey !== 'string' || !apiKey.trim()) {
    throw new TypeError('streamGoogle requires an explicit apiKey.');
  }

  const callerSignals = [...new Set([signal, config.abortSignal].filter(Boolean))];
  const onAbort = (event) => controller.abort(event.target.reason);
  for (const callerSignal of callerSignals) {
    if (callerSignal.aborted) controller.abort(callerSignal.reason);
    else callerSignal.addEventListener('abort', onAbort, { once: true });
  }

  let iterator;
  let failed = false;
  let terminal;
  let promptFeedback;
  let responseId;
  let modelVersion;
  const finishes = new Map();
  try {
    controller.signal.throwIfAborted();
    const clientFactory = dependencies.clientFactory ?? ((options) => new GoogleGenAI(options));
    const client = await clientFactory({
      apiKey,
      vertexai: false,
      httpOptions: { baseUrl: baseURL, apiVersion, headers },
    });
    controller.signal.throwIfAborted();
    const stream = await client.models.generateContentStream({
      model,
      contents,
      config: {
        ...config,
        // Official SDK v3.7.0 models.ts/_afc.ts: continuation defaults to true.
        // Every additional request must remain a visible decision of the caller.
        automaticContinuation: false,
        automaticFunctionCalling: { ...config.automaticFunctionCalling, disable: true },
        httpOptions: {
          ...config.httpOptions,
          retryOptions: { ...config.httpOptions?.retryOptions, attempts: 1 },
        },
        abortSignal: controller.signal,
      },
    });
    iterator = stream[Symbol.asyncIterator]();
    while (true) {
      controller.signal.throwIfAborted();
      const next = await iterator.next();
      controller.signal.throwIfAborted();
      if (next.done) break;
      const chunk = next.value;
      if (chunk.promptFeedback !== undefined) promptFeedback = chunk.promptFeedback;
      if (chunk.responseId !== undefined) responseId = chunk.responseId;
      if (chunk.modelVersion !== undefined) modelVersion = chunk.modelVersion;
      for (const [position, candidate] of (chunk.candidates ?? []).entries()) {
        const candidateIndex = candidate.index ?? position;
        for (const part of candidate.content?.parts ?? []) {
          controller.signal.throwIfAborted();
          yield { type: 'part', part, candidateIndex };
        }
        if (candidate.finishReason) finishes.set(candidateIndex, candidate);
      }
      if (chunk.usageMetadata !== undefined) {
        controller.signal.throwIfAborted();
        yield { type: 'usage', usage: chunk.usageMetadata };
      }
    }
    const candidateIndex = finishes.has(0) ? 0 : finishes.keys().next().value ?? 0;
    const candidate = finishes.get(candidateIndex);
    const reason = candidate?.finishReason ?? promptFeedback?.blockReason;
    if (!reason) {
      const error = new Error('Google stream ended without a finish reason or a prompt block reason.');
      error.code = 'GOOGLE_STREAM_INCOMPLETE';
      throw error;
    }
    terminal = { type: 'finish', reason, candidateIndex, candidate, promptFeedback, responseId, modelVersion };
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    // SDK 3.7.0 releases the stream reader lock but does not cancel its body.
    // Abort first, including on consumer return(), then close the SDK iterator.
    controller.abort();
    for (const callerSignal of callerSignals) callerSignal.removeEventListener('abort', onAbort);
    try {
      await iterator?.return?.();
    } catch (error) {
      if (!failed) throw error;
    }
  }
  yield terminal;
}
