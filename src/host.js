import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Runtime peers belong to the running Harness. Local checkouts can resolve them
// through its installation anchor without a machine-specific path or duplicate.
export async function importHost(name) {
  try { return await import(name); }
  catch (error) {
    if (!['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'].includes(error.code) || !process.env.DSH_INSTALL_DIR) throw error;
    const require = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
    const manifestFile = require.resolve(`${name}/package.json`);
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
    const entry = manifest.exports?.['.'];
    const target = typeof entry === 'object' ? entry.import ?? entry.default : entry;
    const file = typeof target === 'string' ? resolve(dirname(manifestFile), target) : require.resolve(name);
    return import(pathToFileURL(file).href);
  }
}
