import { createHash, randomUUID } from 'node:crypto';

export const REPLAY_FORMAT = 'dsh-gemini-native/v1';
export function blockDigest(block) { return createHash('sha256').update(JSON.stringify(block)).digest('hex'); }

export function imageTarget(image, config) {
  const scale = Math.min(1, Math.sqrt(config.requestImagePixelBudget / (image.width * image.height)));
  return { width: Math.max(1, Math.floor(image.width * scale)), height: Math.max(1, Math.floor(image.height * scale)), maxBytes: config.requestImageMaxBytes };
}

function appendContent(contents, role, parts) {
  if (!parts.length) return;
  if (contents.at(-1)?.role === role) contents.at(-1).parts.push(...parts);
  else contents.push({ role, parts });
}

export async function convertRequest(options, model, config, services = {}) {
  const contents = [];
  const system = options.system ? [options.system] : [];
  const callNames = new Map();
  const imageLengths = [];
  const versions = new Map();
  const imageParts = async block => {
    if (block.offloaded) return [{ text: services.offloadedImageText?.(block.attachment) || '[image omitted to fit request limits]' }];
    if (!model.input.includes('image')) throw new Error('This model does not declare image input; configure its capabilities before sending an image');
    if (!services.attachments) throw new Error('Image input requires the DSH durable attachment service');
    const ref = block.attachment;
    let version = versions.get(ref.attachmentId);
    if (!version) {
      version = await services.attachments.readImageRequest(ref, imageTarget(ref, config), options.signal);
      versions.set(ref.attachmentId, version);
    }
    const data = Buffer.from(version.data).toString('base64');
    imageLengths.push(data.length);
    const access = services.resolveImageAccess?.(ref);
    const handle = services.requestImageHandleText?.(ref, version, access);
    return [...(handle ? [{ text: handle }] : []), { inlineData: { mimeType: version.mediaType, data } }];
  };
  const ordinaryParts = async blocks => {
    const parts = [];
    for (const block of blocks) {
      if (block.type === 'text' && block.text) parts.push({ text: block.text });
      else if (block.type === 'image') parts.push(...await imageParts(block));
      else if (block.type === 'file') throw new Error('Generic file handles must be projected to text by the DSH runtime');
      else if (block.type !== 'text') throw new Error(`Unsupported user or tool content: ${block.type}`);
    }
    return parts;
  };
  for (const message of options.messages) {
    options.signal?.throwIfAborted();
    if (message.role === 'system' && !contents.length) {
      if (message.content.some(block => block.type !== 'text')) throw new Error('System messages may contain only text');
      system.push(message.content.map(block => block.text).join(''));
      continue;
    }
    if (message.role === 'system' || message.role === 'developer') {
      const text = message.content.filter(block => block.type === 'text').map(block => block.text).join('');
      if (message.content.some(block => !['text', 'tool-addition', 'tool-removal'].includes(block.type))) throw new Error('Unsupported developer message content');
      if (text) appendContent(contents, 'user', [{ text: `<system-reminder>\n${text.replaceAll('</system-reminder>', '<\\/system-reminder>')}\n</system-reminder>` }]);
      continue;
    }
    if (message.role === 'assistant') {
      const state = message.source?.provider === options.provider && message.source?.model === options.model ? message.source.replayState : undefined;
      const owned = state?.response?.format === REPLAY_FORMAT && state.response.model === options.model;
      const completeReplay = owned && Array.isArray(state.blocks) && state.blocks.length === message.content.length
        && message.content.every((block, index) => state.blocks[index]?.digest === blockDigest(block));
      const parts = [];
      for (let index = 0; index < message.content.length; index++) {
        const block = message.content[index];
        const saved = owned ? state.blocks?.[index] : undefined;
        let native;
        if (saved?.digest === blockDigest(block) && Array.isArray(saved.parts)) native = structuredClone(saved.parts);
        else if (block.type === 'text') native = [{ text: block.text }];
        else if (block.type === 'reasoning') continue;
        else if (block.type === 'tool-call') native = [{ functionCall: { name: block.name, args: JSON.parse(block.arguments) } }];
        else throw new Error('Unsupported assistant content');
        if (block.type === 'tool-call') {
          const call = native.find(part => part.functionCall)?.functionCall;
          callNames.set(block.id, { name: block.name, nativeId: call?.id });
        }
        parts.push(...native);
      }
      if (completeReplay && Array.isArray(state.response.trailingParts)) parts.push(...structuredClone(state.response.trailingParts));
      appendContent(contents, 'model', parts);
      continue;
    }
    if (message.role === 'tool') {
      const call = callNames.get(message.toolCallId);
      if (!call) throw new Error('Tool result has no matching assistant call in the retained conversation');
      const parts = await ordinaryParts(message.content);
      const text = parts.filter(part => part.text !== undefined).map(part => part.text).join('\n') || '(no output)';
      const images = parts.filter(part => part.inlineData);
      appendContent(contents, 'user', [{ functionResponse: {
        name: call.name,
        ...(call.nativeId ? { id: call.nativeId } : {}),
        response: message.isError ? { error: text } : { output: text },
        ...(images.length ? { parts: images } : {}),
      } }]);
      continue;
    }
    if (message.role === 'user') appendContent(contents, 'user', await ordinaryParts(message.content));
    else throw new Error(`Unsupported history role: ${message.role}`);
  }
  let retainedBytes = imageLengths.reduce((sum, length) => sum + length, 0);
  let offloadImages = 0;
  while (imageLengths.length - offloadImages > (config.maxRequestImages ?? Infinity)
    || retainedBytes > (config.maxRequestImageBytes ?? Infinity)) {
    retainedBytes -= imageLengths[offloadImages++];
  }
  if (offloadImages) {
    const error = new Error('Request images exceed configured image limits');
    error.code = 'IMAGE_OFFLOAD_REQUIRED';
    error.offloadImages = offloadImages;
    throw error;
  }
  const generation = { candidateCount: 1 };
  if (system.length) generation.systemInstruction = system.filter(Boolean).join('\n\n');
  if (options.temperature !== undefined) generation.temperature = options.temperature;
  if (options.maxTokens !== undefined) generation.maxOutputTokens = options.maxTokens;
  if (options.stop?.length) generation.stopSequences = options.stop;
  const effort = options.reasoningEffort ?? model.reasoning?.defaultEffort;
  if (effort !== undefined) {
    const rule = model.reasoning;
    if (!rule || !Object.hasOwn(rule.efforts, effort)) throw new Error(`Reasoning effort '${effort}' is not declared for this model`);
    generation.thinkingConfig = { includeThoughts: true, [rule.parameter]: rule.efforts[effort] };
  }
  const tools = (options.tools ?? []).filter(tool => !tool.deferLoading).map(tool => ({ name: tool.name, description: tool.description, parametersJsonSchema: tool.parameters }));
  // SDK 3.7.0 rejects streamFunctionCallArguments in Developer API mode,
  // including false; leave its non-streaming default and reject partial output.
  if (tools.length) generation.tools = [{ functionDeclarations: tools }];
  return { model: options.model, contents, config: generation };
}

export function mapUsage(usage) {
  const cached = Math.max(0, usage.cachedContentTokenCount ?? 0);
  const prompt = Math.max(0, usage.promptTokenCount ?? 0);
  return {
    inputTokens: Math.max(0, prompt - cached),
    outputTokens: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
    ...(Number.isFinite(usage.totalTokenCount) ? { totalTokens: usage.totalTokenCount } : {}),
    ...(cached ? { cacheReadTokens: cached } : {}),
    ...(usage.thoughtsTokenCount ? { reasoningTokens: usage.thoughtsTokenCount } : {}),
  };
}

export async function* convertResponse(events, model) {
  let active;
  let nextIndex = 0;
  let toolCalls = 0;
  let sawVisible = false;
  const metadata = [];
  const trailingParts = [];
  const close = function* () {
    if (!active) return;
    metadata[active.index] = { digest: blockDigest(active.block), parts: active.parts };
    yield { type: 'block-end', index: active.index, block: active.block };
    active = undefined;
  };
  for await (const event of events) {
    if (event.type === 'part') {
      if (event.candidateIndex !== 0) continue;
      const part = structuredClone(event.part);
      if (part.functionCall) {
        yield* close();
        if (part.functionCall.partialArgs || part.functionCall.willContinue) throw new Error('Unexpected partial function-call stream');
        const call = part.functionCall;
        if (!call.name) throw new Error('Google returned a function call without a name');
        const block = { type: 'tool-call', id: call.id || `dsh_${randomUUID()}`, name: call.name, arguments: JSON.stringify(call.args ?? {}) };
        const index = nextIndex++;
        toolCalls++;
        yield { type: 'block-start', index, blockType: 'tool-call' };
        yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments };
        yield { type: 'block-end', index, block };
        metadata[index] = { digest: blockDigest(block), parts: [...trailingParts.splice(0), part] };
      } else if (typeof part.text === 'string' && part.text.length) {
        const type = part.thought ? 'reasoning' : 'text';
        if (active?.block.type !== type) {
          yield* close();
          active = { index: nextIndex++, block: { type, text: '' }, parts: trailingParts.splice(0) };
          yield { type: 'block-start', index: active.index, blockType: type };
        }
        active.block.text += part.text;
        active.parts.push(part);
        if (type === 'text') sawVisible = true;
        yield { type: type === 'text' ? 'text-delta' : 'reasoning-delta', index: active.index, text: part.text };
      } else if (part.inlineData || part.fileData || part.executableCode || part.codeExecutionResult) {
        throw new Error('Unsupported non-text model output; this adapter advertises text output only');
      } else if (part.thoughtSignature || typeof part.text === 'string') {
        if (active) active.parts.push(part);
        else if (metadata.length) metadata.at(-1).parts.push(part);
        else trailingParts.push(part);
      } else {
        throw new Error('Unsupported Google response part');
      }
    } else if (event.type === 'usage') {
      yield { type: 'usage', usage: mapUsage(event.usage) };
    } else if (event.type === 'finish') {
      yield* close();
      const reason = event.reason;
      let finish;
      if (reason === 'MAX_TOKENS' || reason === 'CONTINUATION') finish = { kind: 'max-tokens' };
      else if (reason !== 'STOP') finish = { kind: 'error', failure: { code: 'CONTENT_REFUSED', message: `Google stopped generation: ${reason || event.promptFeedback?.blockReason || 'unknown reason'}` } };
      else if (!toolCalls && !sawVisible) finish = { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: 'Google returned no text or tool calls' } };
      else finish = { kind: toolCalls ? 'tool-calls' : 'stop' };
      yield {
        type: 'finish', reason: finish,
        ...(['stop', 'tool-calls', 'max-tokens'].includes(finish.kind) ? { replayState: {
          response: {
            format: REPLAY_FORMAT, model, nativeFinishReason: reason, trailingParts,
            ...(event.responseId !== undefined ? { responseId: event.responseId } : {}),
            ...(event.candidate?.continuationToken !== undefined ? { continuationToken: event.candidate.continuationToken } : {}),
          },
          blocks: metadata,
        } } : {}),
      };
      return;
    }
  }
  throw new Error('Google event stream ended without a finish event');
}
