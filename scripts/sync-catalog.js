import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export function convertCatalog(data, source) {
  const models = {};
  for (const protocols of Object.values(data)) {
    for (const model of Object.values(protocols)) {
      if (model.type !== 'chat' || !model.id) continue;
      const input = (model.input ?? []).filter(x => x === 'text' || x === 'image');
      const efforts = Object.fromEntries(Object.entries(model.thinkingLevelMap ?? {}).filter(([, value]) => typeof value === 'string' && value.length));
      models[model.id] = {
        ...(input.length ? { input } : {}),
        ...(Object.keys(efforts).length ? { reasoning: { parameter: 'thinkingLevel', efforts } } : {}),
        source,
      };
    }
  }
  return { schemaVersion: 1, source, description: 'Generated capability metadata, not a claim of account availability. Refresh with npm run sync-catalog. Model availability and token limits come from the Google Models API.', models };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const source = process.argv[2];
  if (!source || new URL(source).protocol !== 'https:') throw new Error('Pass an HTTPS capability catalog URL');
  const response = await fetch(source, { signal: AbortSignal.timeout(30000), redirect: 'error' });
  if (!response.ok) throw new Error(`Capability catalog HTTP ${response.status}`);
  const data = convertCatalog(await response.json(), source);
  if (!Object.keys(data.models).length) throw new Error('Capability source contains no chat models');
  await writeFile(new URL('../catalog.json', import.meta.url), `${JSON.stringify(data, null, 2)}\n`);
  console.log(`Generated capabilities for ${Object.keys(data.models).length} models`);
}
