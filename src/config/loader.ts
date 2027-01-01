/**
 * Config File Loader
 */

import { existsSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ConfigSchema, type ValidatedConfig } from './schema.js';
import { discover, defineConfig, type ProjectConfig } from './defaults.js';
export { defineConfig };

const CONFIG_FILES = [
  'test-runner.config.ts',
  'test-runner.config.js',
  'test-runner.config.mjs',
  'test-runner.config.cjs',
  'test-runner.config.mts',
  'test-runner.config.cts',
];

export function resolveConfigPath(configPath?: string): string {
  const cwd = process.cwd();

  // If explicit path provided, use it
  if (configPath) {
    const fullPath = resolve(cwd, configPath);
    if (!existsSync(fullPath)) {
      throw new Error(`Config file not found: ${fullPath}`);
    }
    return fullPath;
  }

  // Search for config file
  for (const filename of CONFIG_FILES) {
    const fullPath = resolve(cwd, filename);
    if (existsSync(fullPath)) {
      return fullPath;
    }
  }

  const manifest = resolve(cwd, 'package.json');
  if (existsSync(manifest)) return manifest;
  throw new Error(`No config file found. Create one of: ${CONFIG_FILES.join(', ')}`);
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
