import { readFile, stat } from 'node:fs/promises';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = message => Object.assign(new Error(message), { code: 'INVALID_REQUEST' });
const modelId = name => String(name || '').replace(/^models\//, '');
export function validateModelId(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) throw invalid('Model id must be an exact Google model id without a path');
  return id;
}
export function validateBaseURL(value) {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw invalid('baseURL must be an HTTP(S) URL without credentials, query or fragment');
  }
  return url.href.replace(/\/$/, '');
}

export function validateCapability(value = {}) {
  if (!record(value)) throw invalid('Model capability must be an object');
  const result = structuredClone(value);
  for (const key of Object.keys(result)) {
    if (!['name', 'description', 'source', 'input', 'contextWindow', 'maxTokens', 'reasoning'].includes(key)) throw invalid(`Unknown capability field: ${key}`);
  }
  for (const key of ['name', 'description', 'source']) {
    if (result[key] !== undefined && typeof result[key] !== 'string') throw invalid(`${key} must be a string`);
  }
  if (result.input !== undefined && (!Array.isArray(result.input) || !result.input.length || result.input.some(x => !['text', 'image'].includes(x)) || new Set(result.input).size !== result.input.length)) {
    throw invalid('input must be a nonempty array of distinct text and/or image values');
  }
  if (result.reasoning !== undefined && result.reasoning !== null) {
    if (!record(result.reasoning)) throw invalid('reasoning must be an object or null');
    const { parameter, efforts, defaultEffort } = result.reasoning;
    if (Object.keys(result.reasoning).some(key => !['parameter', 'efforts', 'defaultEffort'].includes(key))) throw invalid('Unknown reasoning field');
    if (!['thinkingLevel', 'thinkingBudget'].includes(parameter)) throw invalid('Unknown reasoning parameter');
    if (!record(efforts) || !Object.keys(efforts).length) throw invalid('reasoning.efforts cannot be empty');
    for (const [id, wire] of Object.entries(efforts)) {
      if (!/^[a-z][a-z0-9-]*$/.test(id)) throw invalid('Effort ids must be lowercase slugs');
      if (parameter === 'thinkingLevel' && (typeof wire !== 'string' || !wire.trim())) throw invalid('thinkingLevel values must be nonempty API strings');
      if (parameter === 'thinkingBudget' && (!Number.isSafeInteger(wire) || wire < -1)) throw invalid('thinkingBudget values must be integers >= -1');
    }
    if (defaultEffort !== undefined && !Object.hasOwn(efforts, defaultEffort)) throw invalid('defaultEffort must name a configured effort');
  }
  for (const key of ['contextWindow', 'maxTokens']) {
    if (result[key] !== undefined && (!Number.isSafeInteger(result[key]) || result[key] <= 0)) throw invalid(`${key} must be a positive integer`);
  }
  return result;
}

export function validateOptions(config) {
  if (!record(config) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(config.provider ?? '')) throw invalid('provider must be a nonempty route id');
  if (typeof config.apiKeyRef !== 'string' || !config.apiKeyRef.trim()) throw invalid('apiKeyRef must name a credential reference');
  validateBaseURL(config.baseURL);
  for (const [id, capability] of Object.entries(config.modelOverrides ?? {})) {
    validateModelId(id);
    validateCapability(capability);
  }
  return config;
}

export async function readCapabilities(file) {
  if ((await stat(file)).size > 1024 * 1024) throw invalid('Capability catalog exceeds 1 MiB');
  const value = JSON.parse(await readFile(file, 'utf8'));
  if (!record(value) || value.schemaVersion !== 1 || !record(value.models)) throw invalid('Unsupported capability catalog format');
  return Object.fromEntries(Object.entries(value.models).map(([id, item]) => [validateModelId(id), validateCapability(item)]));
}

const positive = value => Number.isSafeInteger(value) && value > 0 ? value : undefined;
export class ModelCatalog {
  constructor({ config, resolveKey, capabilities, fetch = globalThis.fetch, headers = () => ({}) }) {
    Object.assign(this, { config, resolveKey, capabilities, fetch, headers });
    this.cache = new Map();
    this.cachedAt = new Map();
    this.loadedAt = 0;
  }
  async request(path, signal) {
    const config = this.config();
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(config.discoveryTimeoutMs ?? 15000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const key = await this.resolveKey();
    combined.throwIfAborted();
    try {
      const response = await this.fetch(`${validateBaseURL(config.baseURL)}/${path}`, {
        headers: { ...this.headers(), 'x-goog-api-key': key }, redirect: 'error', signal: combined,
      });
      if (!response.ok) throw Object.assign(new Error(`Google model discovery failed (HTTP ${response.status})`), { status: response.status });
      return await response.json();
    } catch (error) {
      if (combined.aborted) throw combined.reason;
      throw error;
    }
  }
  capability(id) {
    return validateCapability({ ...(this.capabilities[id] ?? {}), ...(this.config().modelOverrides?.[id] ?? {}) });
  }
  admits(id) { return Boolean(this.capability(id).input) || this.config().exposeUnknownModels === true; }
  describe(raw) {
    const id = validateModelId(modelId(raw.name || raw.id));
    if (!this.admits(id)) throw invalid(`Capabilities for '${id}' are unknown. Configure modelOverrides with verified input capabilities, then refresh`);
    const capability = this.capability(id);
    const contextWindow = capability.contextWindow ?? positive(raw.inputTokenLimit);
    const maxTokens = capability.maxTokens ?? positive(raw.outputTokenLimit);
    return {
      id, name: capability.name || raw.displayName || id, description: capability.description || raw.description || '',
      ...(contextWindow ? { contextWindow } : {}), ...(maxTokens ? { maxTokens } : {}),
      input: capability.input ?? ['text'], ...(capability.reasoning ? { reasoning: capability.reasoning } : {}),
      capabilitySource: capability.source || null, discovered: true,
    };
  }
  async list(signal, { refresh = false } = {}) {
    const config = this.config();
    if (!refresh && this.loadedAt && Date.now() - this.loadedAt < (config.catalogTtlMs ?? 300000)) return structuredClone([...this.cache.values()]);
    const next = new Map();
    let pageToken;
    const visited = new Set();
    for (let page = 0; page < (config.discoveryMaxPages ?? 20); page++) {
      const query = new URLSearchParams({ pageSize: '1000' });
      if (pageToken) query.set('pageToken', pageToken);
      const data = await this.request(`models?${query}`, signal);
      if (!record(data) || (data.models !== undefined && !Array.isArray(data.models))) throw invalid('Invalid Google model catalog response');
      for (const raw of data.models ?? []) {
        if (!record(raw)) throw invalid('Invalid Google model metadata');
        if (!Array.isArray(raw.supportedGenerationMethods) || !raw.supportedGenerationMethods.includes('generateContent')) continue;
        const id = validateModelId(modelId(raw.name));
        if (this.admits(id)) next.set(id, this.describe(raw));
      }
      pageToken = data.nextPageToken;
      if (!pageToken) {
        this.cache = next;
        this.loadedAt = Date.now();
        this.cachedAt = new Map([...next.keys()].map(id => [id, this.loadedAt]));
        return structuredClone([...next.values()]);
      }
      if (typeof pageToken !== 'string' || visited.has(pageToken)) throw invalid('Google model discovery returned an invalid or repeated page token');
      visited.add(pageToken);
    }
    throw invalid('Google model discovery exceeded discoveryMaxPages; increase the configuration limit');
  }
  async get(id, signal) {
    validateModelId(id);
    if (!this.admits(id)) throw invalid(`Capabilities for '${id}' are unknown. Configure modelOverrides with verified input capabilities, then refresh`);
    if (this.cache.has(id) && Date.now() - (this.cachedAt.get(id) ?? 0) < (this.config().catalogTtlMs ?? 300000)) return structuredClone(this.cache.get(id));
    const raw = await this.request(`models/${encodeURIComponent(id)}`, signal);
    if (!record(raw) || !Array.isArray(raw.supportedGenerationMethods)) throw invalid('Invalid Google model metadata');
    if (!raw.supportedGenerationMethods.includes('generateContent')) throw invalid('This model does not advertise generateContent');
    const model = this.describe(raw);
    if (model.id !== id) throw invalid('Google discovery returned a different model id');
    this.cache.set(model.id, model);
    this.cachedAt.set(model.id, Date.now());
    return structuredClone(model);
  }
  invalidate() { this.loadedAt = 0; this.cache.clear(); this.cachedAt.clear(); }
}
