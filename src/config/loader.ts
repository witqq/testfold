/**
 * Config File Loader
 */

import { existsSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ConfigSchema, type ValidatedConfig } from './schema.js';
import { configFiles, discover, defineConfig, type ProjectConfig } from './defaults.js';
export { defineConfig };

export function resolveConfigPath(configPath?: string, explainExplicit = false): string {
  const cwd = process.cwd();
  const explicit = configPath && resolve(cwd, configPath);
  if (explicit && !existsSync(explicit)) throw new Error(`Config file not found: ${explicit}`);
  if (explicit && !explainExplicit) return explicit;

  const [legacy, current] = configFiles.map((names) =>
    names.find((name) => existsSync(resolve(cwd, name))),
  );
  if (legacy && current) {
    const choice = explicit
      ? `${configPath} because -c overrides automatic discovery`
      : `${legacy} to preserve the existing configuration`;
    console.warn(
      `Testfold found both ${legacy} and ${current}. Using ${choice}. Node may also discover ${legacy} as a test.`,
    );
  }
  if (explicit) return explicit;
  const file = legacy ?? current;
  if (file) return resolve(cwd, file);
  const manifest = resolve(cwd, 'package.json');
  if (existsSync(manifest)) return manifest;
  throw new Error('No config file found. Create testfold.config.ts or specify a file with -c.');
}

export async function loadConfig(configPath?: string): Promise<ValidatedConfig> {
  const path = resolveConfigPath(configPath);
  if (basename(path) === 'package.json') return ConfigSchema.parse(discover(path));
  const fileUrl = pathToFileURL(path).href;

  // Native Node ESM cannot import .ts files. Use tsx's scoped importer only for
  // TypeScript configs; JavaScript configs stay on the native import path.
  const module = (
    /\.[cm]?ts$/.test(path)
      ? await (await import('tsx/esm/api')).tsImport(fileUrl, import.meta.url)
      : await import(fileUrl)
  ) as { default?: ProjectConfig & { __esModule?: boolean; default?: ProjectConfig } };

  // tsx wraps an ESM default once more in a CommonJS package.
  const config = module.default?.__esModule ? module.default.default : module.default;
  if (!config) {
    throw new Error(`Config file must have a default export: ${path}`);
  }

  // Validate with Zod
  const result = ConfigSchema.safeParse(
    Array.isArray(config.suites) ? defineConfig(config) : config,
  );
  if (!result.success) {
    const errors = result.error.issues
      .map((e) => `  - ${e.path.join('.')}: ${e.message}`)
      .join('\n');
    throw new Error(`Invalid config:\n${errors}`);
  }

  return result.data;
}
