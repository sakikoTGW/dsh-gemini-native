import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importHost } from './src/host.js';
import { createAdapter } from './src/adapter.js';
import { readCapabilities, validateCapability, validateModelId, validateOptions } from './src/catalog.js';

const llm = await importHost('@deepseek-ai/dsh-llm');
const credentials = await importHost('@deepseek-ai/dsh-credentials');
const { default: z } = await importHost('@deepseek-ai/schemastery');
const tools = await importHost('@deepseek-ai/dsh-tools');
const reasoning = z.object({
  parameter: z.union(['thinkingLevel', 'thinkingBudget']).required(),
  efforts: z.dict(z.union([z.string(), z.number()])).required(),
  defaultEffort: z.string(),
});
const override = z.object({
  name: z.string(), description: z.string(), source: z.string(),
  input: z.union([z.array(z.union(['text', 'image'])), z.never()]),
  contextWindow: z.number().step(1).min(1), maxTokens: z.number().step(1).min(1),
  reasoning: z.union([reasoning, z.const(null), z.never()]),
});
export const name = 'gemini-native';
export const inject = ['llm', 'credentials', 'tools'];
const options = z.object({
  provider: z.string().default('gemini-native'),
  displayName: z.string().default('Gemini native'),
  apiKeyRef: z.string().role('credential-ref').default('GEMINI_API_KEY'),
  baseURL: z.string().default('https://generativelanguage.googleapis.com/v1beta'),
  capabilityCatalog: z.string().default(''),
  modelOverrides: z.dict(override).default({}),
  catalogTtlMs: z.number().step(1).min(0).default(300000),
  discoveryTimeoutMs: z.number().step(1).min(1).max(2147483647).default(15000),
  discoveryMaxPages: z.number().step(1).min(1).max(100).default(20),
  requestTimeoutMs: z.number().step(1).min(1).max(2147483647).default(180000),
  requestImagePixelBudget: z.number().step(1).min(1).default(4194304),
  requestImageMaxBytes: z.number().step(1).min(1).default(1048576),
  maxRequestImageBytes: z.number().step(1).min(1).default(20971520),
  maxRequestImages: z.number().step(1).min(1).default(50),
  maxRetries: z.number().step(1).min(0).max(10).default(2),
  exposeUnknownModels: z.boolean().default(false),
}).default({});
export const Config = z.object({ options: z.transform(options, validateOptions, true).default({}) });

export async function apply(ctx, config) {
  const getConfig = () => config.options;
  const catalogPath = () => getConfig().capabilityCatalog ? resolve(getConfig().capabilityCatalog) : fileURLToPath(new URL('./catalog.json', import.meta.url));
  const initialCapabilities = await readCapabilities(catalogPath());
  const adapter = createAdapter(llm, {
    resolveKey: async ref => {
      const hit = await ctx.credentials.resolve(credentials.credentialRef(ref));
      if (!hit?.value) throw new llm.LlmError(`Configure the credential reference ${ref} before using Gemini native`, 'MISSING_CREDENTIAL');
      return llm.assertUsableApiKey(hit.value, 'dsh-gemini-native', ref);
    },
    attachments: () => ctx.get('attachments'),
    resolveImageAccess: (attachments, ref) => attachments ? llm.resolveImageAttachmentAccess(attachments, path => ctx.get('fs')?.processPathFromHostPath(path), ref) : undefined,
    warn: message => ctx.logger.warn(message),
  }, getConfig, initialCapabilities);
  ctx.llm.registerAdapter([getConfig().provider], adapter);
  // Ordinary config edits use the Loader's lifecycle. A new adapter generation
  // rereads the catalog; calls already prepared retain their original snapshot.
  ctx.on('internal/config', (fiber, next) => {
    const raw = next();
    if (fiber === ctx.fiber) {
      const candidate = Config(raw).options;
      if (candidate.provider !== config.options.provider && ctx.llm.listProviders().some(item => item.id === candidate.provider)) {
        throw new llm.LlmError(`Provider '${candidate.provider}' already has an adapter`, 'DUPLICATE_ADAPTER');
      }
    }
    return raw;
  });
  ctx.tools.register(tools.defineTool({
    name: 'gemini_native_models',
    description: 'List or refresh Gemini native models and discovery errors. Configure a model capability override only when the user requests that change. Google discovery supplies model availability and token limits; verified catalog data supplies image and thinking support. Never put API keys in arguments.',
    parameters: {
      action: { type: 'string', enum: ['list', 'refresh', 'configure'], required: true },
      model: { type: 'string', description: 'Exact Google API model id; required for configure.' },
      capability: { type: 'json', description: 'For configure: capability object with input, contextWindow, maxTokens, reasoning:{parameter,efforts,defaultEffort?}; reasoning:null disables inherited reasoning; capability:null removes the override.' },
    },
    output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result, null, 2) }] },
    async execute(args, exec) {
      if (args.action === 'configure') {
        validateModelId(args.model);
        if (args.capability === undefined) throw new Error('configure requires capability (or null to remove the override)');
        const capability = args.capability === null ? null : validateCapability(args.capability);
        const editor = ctx.get('configEditor');
        const entry = ctx.fiber.entry;
        if (!editor || entry === undefined) throw new Error('This profile does not provide a configuration editor');
        await editor.edit(entry, current => {
          const modelOverrides = { ...current.options?.modelOverrides };
          if (capability === null) delete modelOverrides[args.model];
          else modelOverrides[args.model] = capability;
          return { ...current, options: { ...current.options, modelOverrides } };
        });
        return { provider: getConfig().provider, model: args.model, capability, saved: true, message: 'Configuration saved through DSH. Run list to inspect the reloaded catalog.' };
      }
      if (args.action === 'refresh') { adapter.capabilities = await readCapabilities(catalogPath()); adapter.generation = null; }
      const result = await adapter.inspect({ refresh: args.action === 'refresh', signal: exec.signal });
      if (args.action === 'refresh') ctx.emit('llm/models-updated', getConfig().provider);
      return result;
    },
  }));
}
