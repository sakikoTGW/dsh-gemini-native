import { ModelCatalog, validateOptions } from './catalog.js';
import { convertRequest, convertResponse, imageTarget } from './conversion.js';
import { streamGoogle } from './google-transport.js';

const stableCodes = new Set(['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'INVALID_REQUEST', 'IMAGE_OFFLOAD_REQUIRED', 'CONTENT_REFUSED', 'EMPTY_RESPONSE', 'AUTH', 'RATE_LIMIT', 'QUOTA', 'SERVER', 'TIMEOUT', 'ABORTED']);
export function failureOf(error, key) {
  let message = String(error?.failure?.message || error?.message || 'Gemini request failed');
  if (key) message = message.replaceAll(key, '[redacted]');
  message = message.replace(/([?&](?:key|api_key)=)[^&\s]+/gi, '$1[redacted]').slice(0, 3000);
  const status = Number(error?.status || error?.response?.status || error?.failure?.status);
  const owned = error?.failure?.code ?? error?.code;
  let code = 'TRANSPORT';
  if (stableCodes.has(owned)) code = owned;
  else if (error?.name === 'TimeoutError') code = 'TIMEOUT';
  else if (error?.name === 'AbortError') code = 'ABORTED';
  else if ([401, 403].includes(status)) code = 'AUTH';
  else if (status === 429) code = /quota|billing|exhausted/i.test(message) ? 'QUOTA' : 'RATE_LIMIT';
  else if ([400, 404, 413].includes(status)) code = 'INVALID_REQUEST';
  else if (status >= 500) code = 'SERVER';
  return { code, message, ...(Number.isInteger(status) && status > 0 ? { status } : {}), ...(error?.offloadImages ? { offloadImages: error.offloadImages } : {}) };
}

export function createAdapter(host, services, getConfig, initialCapabilities) {
  return new class GeminiNativeAdapter extends host.LlmAdapter {
    constructor() { super(); this.capabilities = initialCapabilities; this.generation = null; this.lastDiscoveryError = null; }
    providerInfo(provider) { return { id: provider, name: getConfig().displayName }; }
    providerRetryPolicy() { return host.resolveRetryPolicy({ mode: 'normal', maxRetries: getConfig().maxRetries ?? 2 }, 'dsh-gemini-native'); }
    current() {
      const config = structuredClone(validateOptions(getConfig()));
      const signature = JSON.stringify(config);
      if (this.generation?.signature === signature && this.generation.capabilities === this.capabilities) return this.generation;
      const generation = {
        signature, config, capabilities: this.capabilities,
        catalog: new ModelCatalog({ config: () => config, resolveKey: () => services.resolveKey(config.apiKeyRef), capabilities: this.capabilities, fetch: services.fetch, headers: () => host.attributionHeaders() }),
      };
      this.generation = generation;
      return generation;
    }
    listModels(provider) {
      return this.current().catalog.list().then(models => {
        this.lastDiscoveryError = null;
        return models.map(model => this.advertise(provider, model));
      }).catch(error => { this.lastDiscoveryError = failureOf(error); services.warn?.(this.lastDiscoveryError.message); return []; });
    }
    advertise(provider, model) { return { provider, id: model.id, name: model.name, description: model.description, inputModalities: [...model.input] }; }
    resolveInfo(provider, model) {
      return {
        ...this.advertise(provider, model),
        ...(model.contextWindow ? { context: { contextWindow: model.contextWindow } } : {}),
        ...(model.maxTokens ? { defaultMaxTokens: model.maxTokens } : {}),
        ...(model.reasoning ? { reasoning: { efforts: Object.keys(model.reasoning.efforts).map(id => ({ id, name: id })), ...(model.reasoning.defaultEffort ? { defaultEffort: model.reasoning.defaultEffort } : {}) } } : {}),
      };
    }
    async resolveModel(provider, id, signal) { return this.resolveInfo(provider, await this.current().catalog.get(id, signal)); }
    imageRequestTarget(_provider, _id, image) { return imageTarget(image, this.current().config); }
    async prepareCall(provider, id, signal) {
      const generation = this.current();
      const model = await generation.catalog.get(id, signal);
      return { model: this.resolveInfo(provider, model), stream: options => this.streamPrepared(options, generation, model) };
    }
    async *stream(options) {
      const generation = this.current();
      const model = await generation.catalog.get(options.model, options.signal);
      yield* this.streamPrepared(options, generation, model);
    }
    async *streamPrepared(options, generation, model) {
      let key, signal;
      try {
        const { config } = generation;
        const timeout = AbortSignal.timeout(config.requestTimeoutMs ?? 180000);
        signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
        signal.throwIfAborted();
        key = await services.resolveKey(config.apiKeyRef);
        signal.throwIfAborted();
        const attachments = services.attachments?.();
        const request = await convertRequest({ ...options, signal }, model, config, {
          attachments, requestImageHandleText: host.requestImageHandleText, offloadedImageText: host.offloadedImageText,
          resolveImageAccess: ref => services.resolveImageAccess?.(attachments, ref),
        });
        signal.throwIfAborted();
        const events = (services.transport ?? streamGoogle)({ ...request, apiKey: key, baseURL: config.baseURL, apiVersion: '', headers: host.attributionHeaders(), signal });
        yield* convertResponse(events, model.id);
      } catch (error) {
        // The SDK may wrap a deadline in AbortError. The owned signal preserves
        // whether this was the request deadline or the user's cancellation.
        const failure = failureOf(signal?.aborted ? signal.reason : error, key);
        yield { type: 'finish', reason: { kind: failure.code === 'ABORTED' ? 'aborted' : 'error', failure } };
      }
    }
    async inspect({ refresh = false, signal } = {}) {
      const generation = this.current();
      try {
        const models = await generation.catalog.list(signal, { refresh });
        this.lastDiscoveryError = null;
        return { provider: generation.config.provider, models, error: null };
      } catch (error) {
        const failure = failureOf(error);
        this.lastDiscoveryError = failure;
        return { provider: generation.config.provider, models: [], error: failure };
      }
    }
  }();
}
